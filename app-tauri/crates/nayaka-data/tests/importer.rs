mod common;

use std::fs::{self, File};
use std::io::Write;
use std::path::Path;

use common::{all, read, setup, source};
use nayaka_data::importer::{GitSource, extract_zip, git_subdir, parse_git_url, remove_temp, scan_folder};
use nayaka_data::registry::MANAGED_MARKER;
use serde_json::{Value, json};
use zip::write::SimpleFileOptions;

fn skill(name: &str) -> String {
    format!("---\nname: {name}\ndescription: Deskripsi\n---\n# {name}\n")
}

fn zip(file: &Path, entries: &[(&str, &str)]) {
    let mut z = zip::ZipWriter::new(File::create(file).unwrap());
    for (name, text) in entries {
        z.start_file(*name, SimpleFileOptions::default()).unwrap();
        z.write_all(text.as_bytes()).unwrap();
    }
    z.finish().unwrap();
}

fn names<'a>(all: impl IntoIterator<Item = &'a String>) -> Vec<&'a str> {
    all.into_iter().map(String::as_str).collect()
}

#[test]
fn one_skill() {
    let dir = source(&[("SKILL.md", &skill("Nota PDF"))]);
    let r = scan_folder(dir.path(), None).unwrap();
    assert!(r.plugins.is_empty() && r.title == "nota-pdf");
    assert_eq!((r.skills[0].name.as_str(), r.skills[0].description.as_str()), ("nota-pdf", "Deskripsi"));
}

#[test]
fn claude_plugin() {
    let dir = source(&[
        (".claude-plugin/plugin.json", r#"{"name":"kasir","description":"Alat kasir"}"#),
        ("skills/struk/SKILL.md", &skill("struk")),
        ("skills/stok/SKILL.md", &skill("stok")),
        (".mcp.json", r#"{"mcpServers":{"kasir-db":{"command":"node","args":["${CLAUDE_PLUGIN_ROOT}/server.js"],"env":{"DB_TOKEN":"${KASIR_TOKEN}"}}}}"#),
        ("commands/laporan.md", "# laporan"),
    ]);
    let r = scan_folder(dir.path(), None).unwrap();
    let p = &r.plugins[0];
    assert_eq!((r.plugins.len(), p.name.as_str(), p.format), (1, "kasir", "claude"));
    assert_eq!(names(p.skills.iter().map(|s| &s.name)), ["stok", "struk"]);
    assert_eq!((p.mcp[0].input.name.as_str(), names(&p.mcp[0].env_vars)), ("kasir-db", vec!["KASIR_TOKEN"]));
    assert!(p.notes.join(" ").contains("slash commands"));
}

#[test]
fn antigravity_gemini_marketplace_and_collections() {
    let ag = source(&[
        ("plugin.json", r#"{"name":"ag-kit"}"#),
        ("mcp_config.json", r#"{"mcpServers":{"web":{"serverUrl":"https://contoh.test/mcp"},"mati":{"command":"x","disabled":true}}}"#),
        ("skills/a/SKILL.md", &skill("a")),
    ]);
    let r = scan_folder(ag.path(), None).unwrap();
    let p = &r.plugins[0];
    assert_eq!((p.format, p.mcp.len(), p.skills.len()), ("antigravity", 1, 1));
    assert_eq!((p.mcp[0].input.transport.as_str(), p.mcp[0].input.url.as_deref()), ("http", Some("https://contoh.test/mcp")));
    assert!(p.notes.join(" ").contains("disabled"));

    let gem = source(&[("gemini-extension.json", r#"{"name":"gem-ext","mcpServers":{"cari":{"command":["npx","-y","cari-mcp"]}}}"#)]);
    let r = scan_folder(gem.path(), None).unwrap();
    let i = &r.plugins[0].mcp[0].input;
    assert_eq!((r.plugins[0].format, i.command.as_deref(), names(&i.args)), ("gemini", Some("npx"), vec!["-y", "cari-mcp"]));

    let market = source(&[
        (".claude-plugin/marketplace.json", r#"{"name":"toko","plugins":[{"name":"satu","source":"./plugins/satu"},{"name":"luar","source":{"repo":"x/y"}},{"name":"jahat","source":"../../luar"}]}"#),
        ("plugins/satu/.claude-plugin/plugin.json", r#"{"name":"satu"}"#),
        ("plugins/satu/skills/s1/SKILL.md", &skill("s1")),
    ]);
    let r = scan_folder(market.path(), None).unwrap();
    assert_eq!((r.title.as_str(), r.plugins.len(), r.plugins[0].name.as_str(), r.notes.len()), ("toko", 1, "satu", 2));

    let many = source(&[("skills/x/SKILL.md", &skill("x")), ("y/SKILL.md", &skill("y")), ("README.md", "hai")]);
    assert_eq!(names(scan_folder(many.path(), None).unwrap().skills.iter().map(|s| &s.name)), ["y", "x"]);

    let none = source(&[("README.md", "kosong")]);
    assert!(scan_folder(none.path(), None).err().unwrap().starts_with("No recognizable skill"));
    let bad = source(&[("plugin.json", "{")]);
    assert_eq!(scan_folder(bad.path(), None).err().unwrap(), "File plugin.json could not be read (not valid JSON).");
}

#[test]
fn zip_files_are_unwrapped_and_cannot_write_outside() {
    let dir = tempfile::tempdir().unwrap();
    let p = |n: &str| dir.path().join(n);
    zip(&p("ok.zip"), &[("nota/SKILL.md", &skill("nota")), ("nota/ref.txt", "isi")]);
    let out = extract_zip(&p("ok.zip"), Some(dir.path())).unwrap();
    assert_eq!(scan_folder(&out, None).unwrap().skills[0].name, "nota");
    remove_temp(&out);
    assert!(!out.parent().unwrap().exists() && dir.path().exists());

    zip(&p("jahat.zip"), &[("../../keluar.txt", "x")]);
    assert_eq!(extract_zip(&p("jahat.zip"), Some(dir.path())).unwrap_err(), "Unsafe zip contents: ../../keluar.txt");
    fs::write(p("bukan.zip"), "bukan zip").unwrap();
    assert_eq!(extract_zip(&p("bukan.zip"), Some(dir.path())).unwrap_err(), "This file is not a valid zip.");
    // Nothing is left of the refused files.
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
}

#[test]
fn git_addresses() {
    let src = |url: &str, branch: Option<&str>, subdir: Option<&str>| GitSource { url: url.into(), branch: branch.map(Into::into), subdir: subdir.map(Into::into) };
    assert_eq!(parse_git_url("https://github.com/anthropics/skills").unwrap(), src("https://github.com/anthropics/skills.git", None, None));
    assert_eq!(parse_git_url(" https://github.com/o/r/tree/main/skills/pdf%20x ").unwrap(), src("https://github.com/o/r.git", Some("main"), Some("skills/pdf x")));
    assert_eq!(parse_git_url("https://gitlab.com/o/r.git").unwrap(), src("https://gitlab.com/o/r.git", None, None));
    for (bad, why) in [("git@github.com:o/r.git", "Invalid address"), ("file:///C:/rahasia", "https"), ("http://github.com/o/r", "https"), ("https://user:pass@github.com/o/r", "password")] {
        assert!(parse_git_url(bad).unwrap_err().contains(why), "{bad}");
    }
    let repo = source(&[("skills/pdf/SKILL.md", &skill("pdf"))]);
    assert_eq!(git_subdir(repo.path(), Some("skills/pdf")).unwrap(), repo.path().join("skills/pdf"));
    assert!(git_subdir(repo.path(), Some("../..")).unwrap_err().contains("does not exist"));
}

#[test]
fn plugin_from_import_to_removal() {
    let s = setup();
    let mut reg = s.registry(&[("KASIR_TOKEN", "t0ken")]);
    let dir = source(&[
        (".claude-plugin/plugin.json", r#"{"name":"Kasir Toko","description":"Alat kasir"}"#),
        ("skills/struk/SKILL.md", &skill("struk")),
        ("skills/stok/SKILL.md", &skill("stok")),
        ("server.js", "console.log(1)"),
        (".mcp.json", r#"{"mcpServers":{"kasir-db":{"command":"node","args":["${CLAUDE_PLUGIN_ROOT}/server.js"],"env":{"DB_TOKEN":"${KASIR_TOKEN}","MODE":"${MODE:-prod}"}},"kasir-web":{"url":"https://contoh.test/mcp"}}}"#),
    ]);
    let scan = scan_folder(dir.path(), None).unwrap();
    let mcp: Value = reg.preview(&scan)["plugins"][0]["mcp"].clone();
    assert_eq!(all(&mcp, "key"), ["Kasir Toko::kasir-db", "Kasir Toko::kasir-web"]);
    assert_eq!(mcp[0]["missingEnv"], json!([]));

    let res = reg.import_scan(&scan, "asal", Some(&["struk".into(), "Kasir Toko::kasir-db".into()])).unwrap();
    assert_eq!(serde_json::to_value(res).unwrap(), json!({ "addedSkills": ["struk"], "addedMcp": ["kasir-db"], "skipped": [] }));
    let v = reg.view();
    assert_eq!(v["plugins"], json!([{ "name": "Kasir Toko", "description": "Alat kasir", "format": "claude", "source": "asal", "skills": ["struk"], "mcpServers": ["kasir-db"] }]));
    assert_eq!(v["skills"][0]["installedFor"], json!(["claude", "codex", "antigravity", "opencode"]));
    assert!(s.home.join(".claude/skills/struk").join(MANAGED_MARKER).exists());
    let copied = s.data.join("plugins/kasir-toko");
    for agent in ["claude", "codex", "antigravity", "opencode"] {
        let m = reg.mcp_for(agent).unwrap().remove(0);
        assert_eq!(m.args.iter().map(std::path::Path::new).collect::<Vec<_>>(), [copied.join("server.js")]);
        assert_eq!(m.env, [("DB_TOKEN".to_owned(), "t0ken".to_owned()), ("MODE".to_owned(), "prod".to_owned())]);
    }

    let again = reg.import_scan(&scan, "asal", None).unwrap();
    assert!(again.skipped.join(" ").contains("already imported"));
    assert_eq!(reg.view()["mcpServers"].as_array().unwrap().len(), 1);

    reg.remove_plugin("Kasir Toko").unwrap();
    let v = reg.view();
    assert_eq!((&v["plugins"], &v["skills"], &v["mcpServers"]), (&json!([]), &json!([]), &json!([])));
    assert!(!s.home.join(".claude/skills/struk").exists() && !copied.exists() && dir.path().join("server.js").exists());
}

#[test]
fn a_plugin_named_with_dots_cannot_delete_the_data_folder() {
    let s = setup();
    let mut reg = s.registry(&[]);
    fs::write(s.data.join("settings.json"), "{}").unwrap();
    let dir = source(&[(".claude-plugin/plugin.json", r#"{"name":".."}"#), (".mcp.json", r#"{"x":{"command":"y"}}"#)]);
    reg.import_scan(&scan_folder(dir.path(), None).unwrap(), "asal", None).unwrap();
    assert_eq!(read(s.data.join("settings.json")), "{}");
    assert!(s.data.join("plugins/plugin/.mcp.json").exists());
    reg.remove_plugin("..").unwrap();
    assert!(s.data.join("settings.json").exists() && !s.data.join("plugins/plugin").exists());
}

#[test]
fn a_collection_skips_what_is_there() {
    let s = setup();
    let mut reg = s.registry(&[]);
    let one = source(&[("SKILL.md", &skill("pdf"))]);
    reg.import_scan(&scan_folder(one.path(), None).unwrap(), "a", None).unwrap();
    let many = source(&[("pdf/SKILL.md", &skill("pdf")), ("xlsx/SKILL.md", &skill("xlsx"))]);
    let scan = scan_folder(many.path(), None).unwrap();
    let marks: Vec<bool> = reg.preview(&scan)["skills"].as_array().unwrap().iter().map(|s| s["exists"] == true).collect();
    assert_eq!(marks, [true, false]);
    let res = reg.import_scan(&scan, "b", None).unwrap();
    assert_eq!((res.added_skills, res.skipped), (vec!["xlsx".to_owned()], vec!["Skill \"pdf\" already exists, so it was skipped.".to_owned()]));
}
