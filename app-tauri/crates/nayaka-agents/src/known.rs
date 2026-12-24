//! What Nayaka knows about agents besides starting them over ACP: programs people already have on their computer,
//! the arguments for a terminal, the official update command and the logo.

use nayaka_data::util::{Result, trim};

/// An agent that is offered as soon as its program is on the computer. Its agent id is "acp:<id>".
pub struct Known {
    /// Id in the ACP Registry, when it is there.
    pub id: &'static str,
    pub name: &'static str,
    pub bin: &'static str,
    /// Arguments that make the program speak ACP. Empty: it only works in a terminal.
    pub acp: &'static [&'static str],
    pub site: &'static str,
    pub icon: &'static str,
}

macro_rules! known {
    ($($id:literal, $name:literal, $bin:literal, [$($acp:literal),*], $site:literal, $icon:expr;)*) => {
        &[$(Known { id: $id, name: $name, bin: $bin, acp: &[$($acp),*], site: $site, icon: $icon }),*]
    };
}

// The ACP arguments and most logos are those of the ACP Registry; the logo of Hermes is from LobeHub Icons (MIT).
pub const KNOWN: &[Known] = known! {
    "aider", "Aider", "aider", [], "https://aider.chat", "";
    "amp", "Amp", "amp", [], "https://ampcode.com", include_str!("icons/amp.svg");
    "auggie", "Auggie CLI", "auggie", ["--acp"], "https://www.augmentcode.com", include_str!("icons/auggie.svg");
    "cline", "Cline", "cline", ["--acp"], "https://cline.bot/cli", include_str!("icons/cline.svg");
    "codebuddy-code", "Codebuddy Code", "codebuddy", ["--acp"], "https://www.codebuddy.cn/cli/", include_str!("icons/codebuddy-code.svg");
    "crush", "Crush", "crush", [], "https://github.com/charmbracelet/crush", "";
    "cursor", "Cursor", "cursor-agent", ["acp"], "https://cursor.com/cli", include_str!("icons/cursor.svg");
    "devin", "Devin", "devin", ["acp"], "https://docs.devin.ai/cli", include_str!("icons/devin.svg");
    "factory-droid", "Factory Droid", "droid", ["exec", "--output-format", "acp-daemon"], "https://factory.ai/product/cli", include_str!("icons/factory-droid.svg");
    "gemini", "Gemini CLI", "gemini", ["--acp"], "https://geminicli.com", include_str!("icons/gemini.svg");
    "github-copilot-cli", "GitHub Copilot", "copilot", ["--acp"], "https://github.com/features/copilot/cli/", include_str!("icons/github-copilot-cli.svg");
    "goose", "goose", "goose", ["acp"], "https://block.github.io/goose/", include_str!("icons/goose.svg");
    "grok-build", "Grok Build", "grok", ["agent", "stdio"], "https://x.ai/cli", include_str!("icons/grok-build.svg");
    "hermes", "Hermes", "hermes", ["acp"], "https://github.com/NousResearch/hermes-agent", include_str!("icons/hermes.svg");
    "junie", "Junie", "junie", ["--acp=true"], "https://junie.jetbrains.com", include_str!("icons/junie.svg");
    "kilo", "Kilo", "kilo", ["acp"], "https://kilo.ai", include_str!("icons/kilo.svg");
    "kimi-code", "Kimi Code", "kimi", ["acp"], "https://moonshotai.github.io/kimi-code/", include_str!("icons/kimi-code.svg");
    "kiro", "Kiro CLI", "kiro-cli", ["acp"], "https://kiro.dev/docs/cli/", include_str!("icons/kiro.svg");
    "qoder", "Qoder CLI", "qodercli", ["--acp"], "https://qoder.com", include_str!("icons/qoder.svg");
    "qwen-code", "Qwen Code", "qwen", ["--acp"], "https://qwenlm.github.io/qwen-code-docs/", include_str!("icons/qwen-code.svg");
};

pub fn known(agent: &str) -> Option<&'static Known> {
    let id = agent.strip_prefix("acp:")?;
    KNOWN.iter().find(|k| k.id == id)
}

/// Arguments with which the program works in a terminal without asking. Empty: it has none that Nayaka knows.
pub fn full_access(agent: &str) -> &'static [&'static str] {
    match agent {
        "claude" | "antigravity" | "acp:codebuddy-code" | "acp:qoder" => &["--dangerously-skip-permissions"],
        "codex" => &["--dangerously-bypass-approvals-and-sandbox"],
        "opencode" => &["--auto"],
        "acp:gemini" | "acp:github-copilot-cli" | "acp:cursor" | "acp:hermes" | "acp:crush" => &["--yolo"],
        "acp:qwen-code" => &["--approval-mode", "yolo"],
        "acp:kimi-code" => &["--auto"],
        "acp:cline" => &["--auto-approve", "true"],
        "acp:grok-build" => &["--permission-mode", "bypassPermissions"],
        "acp:factory-droid" => &["--auto", "high"],
        "acp:aider" => &["--yes-always"],
        "acp:amp" => &["--dangerously-allow-all"],
        _ => &[],
    }
}

/// The command of the program that updates itself, and its npm package, which tells the newest version.
pub fn updater(agent: &str) -> Option<(&'static str, Option<&'static str>)> {
    Some(match agent {
        "claude" => ("update", Some("@anthropic-ai/claude-code")),
        "codex" => ("update", Some("@openai/codex")),
        "opencode" => ("upgrade", Some("opencode-ai")),
        "antigravity" | "acp:hermes" => ("update", None),
        _ => return None,
    })
}

pub fn site(agent: &str) -> Option<&'static str> {
    Some(match agent {
        "claude" => "https://claude.com/claude-code",
        "codex" => "https://developers.openai.com/codex",
        "antigravity" => "https://antigravity.google",
        "opencode" => "https://opencode.ai",
        _ => known(agent)?.site,
    })
}

/// Splits arguments the way a shell does: spaces separate, quotes keep text together.
pub fn split_args(line: &str) -> Result<Vec<String>> {
    let (mut out, mut word, mut quote) = (vec![], None::<String>, None);
    for c in trim(line).chars() {
        match quote {
            Some(q) if c == q => quote = None,
            None if c == '"' || c == '\'' => {
                quote = Some(c);
                word.get_or_insert_default();
            }
            None if c.is_whitespace() => out.extend(word.take()),
            _ => word.get_or_insert_default().push(c),
        }
    }
    if quote.is_some() {
        return Err("A quotation mark in the arguments is not closed.".into());
    }
    out.extend(word);
    Ok(out)
}

/// The part of `1.2.3` in the text a program gives for `--version`.
pub fn version_in(text: &str) -> Option<&str> {
    let digits = |s: &str| s.bytes().take_while(u8::is_ascii_digit).count();
    let mut at = 0;
    while at < text.len() {
        let rest = &text[at..];
        let step = digits(rest);
        if step == 0 {
            at += rest.chars().next()?.len_utf8();
            continue;
        }
        let mut end = step;
        let mut parts = 1;
        while parts < 3 && rest[end..].starts_with('.') && digits(&rest[end + 1..]) > 0 {
            end += 1 + digits(&rest[end + 1..]);
            parts += 1;
        }
        if parts == 3 {
            return Some(&rest[..end]);
        }
        at += end;
    }
    None
}

/// Whether `new` is a later version than `old`, by the first three numbers.
pub fn newer(new: &str, old: &str) -> bool {
    let numbers = |v: &str| version_in(v).map(|v| v.split('.').map(|n| n.parse::<u64>().unwrap_or(0)).collect::<Vec<_>>());
    matches!((numbers(new), numbers(old)), (Some(n), Some(o)) if n > o)
}
