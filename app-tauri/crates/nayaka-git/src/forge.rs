//! Pull requests, issues and CI through the official programs: GitHub CLI (gh) or GitLab CLI (glab).
//! Login belongs to those programs; Nayaka stores no token.

use std::ffi::OsStr;
use std::path::Path;
use std::time::Duration;

use serde::Serialize;
use serde_json::Value;

use crate::exec::{Output, exec};
use crate::text::cut16;

const NO_GH: &str = "GitHub CLI (gh) is not installed. Install it from https://cli.github.com and run: gh auth login";
const NO_GLAB: &str = "GitLab CLI (glab) is not installed. Install it from https://gitlab.com/gitlab-org/cli and run: glab auth login";

async fn run(program: &str, args: &[&str], cwd: &Path) -> Output {
    let env = [("GH_PROMPT_DISABLED", OsStr::new("1")), ("NO_COLOR", OsStr::new("1")), ("GIT_TERMINAL_PROMPT", OsStr::new("0"))];
    exec(program, args, cwd, &env, Some(Duration::from_secs(60))).await
}

fn told(o: &Output) -> &str {
    [o.stderr.as_str(), &o.stdout, o.problem.as_deref().unwrap_or_default()].into_iter().find(|s| !s.is_empty()).unwrap_or_default().trim()
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Forge {
    GitHub,
    GitLab,
}

/// The Git service behind the address of the remote.
pub fn forge_of(url: &str) -> Option<Forge> {
    let url = url.to_ascii_lowercase();
    if url.contains("github.com/") || url.contains("github.com:") {
        Some(Forge::GitHub)
    } else if url.contains("gitlab.") {
        Some(Forge::GitLab)
    } else {
        None
    }
}

pub async fn remote_url(dir: &Path) -> Option<String> {
    let r = run("git", &["remote", "get-url", "origin"], dir).await;
    r.ok().then(|| r.stdout.trim().to_string())
}

/// Opens a pull request (GitHub) or merge request (GitLab) from branch `head` into `base`. Returns its address.
pub async fn create_pull_request(dir: &Path, head: &str, base: &str, title: &str, body: &str) -> Result<String, String> {
    let url = remote_url(dir).await.ok_or("This repo does not have an \"origin\" remote yet.")?;
    let (program, args, missing) = match forge_of(&url) {
        Some(Forge::GitHub) => ("gh", vec!["pr", "create", "--head", head, "--base", base, "--title", title, "--body", body], NO_GH),
        Some(Forge::GitLab) => ("glab", vec!["mr", "create", "--source-branch", head, "--target-branch", base, "--title", title, "--description", body, "--yes"], NO_GLAB),
        None => return Err("Automatic pull requests are only available for repos on GitHub or GitLab.".into()),
    };
    let r = run(program, &args, dir).await;
    match r.code {
        0 => Ok(last_url(&r.stdout).unwrap_or(r.stdout.trim()).to_string()),
        127 => Err(missing.into()),
        _ => Err(format!("{program} {} create failed: {}", args[0], told(&r))),
    }
}

fn last_url(text: &str) -> Option<&str> {
    text.split_whitespace().rev().find_map(|w| ["https://", "http://"].iter().filter_map(|p| w.find(p)).min().map(|i| &w[i..]))
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Ci {
    Success,
    Failure,
    Pending,
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PrView {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub branch: String,
    pub author: String,
    pub draft: bool,
    pub ci: Ci,
    pub review: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct IssueView {
    pub number: u64,
    pub title: String,
    pub url: String,
    pub author: String,
    pub labels: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Overview {
    pub repo: String,
    pub prs: Vec<PrView>,
    pub issues: Vec<IssueView>,
}

fn text(v: &Value, max: usize) -> String {
    cut16(v.as_str().unwrap_or_default(), max).0.to_string()
}

/// Sums up gh's statusCheckRollup: failure when one failed, pending when one is still running.
pub fn ci_of(rollup: &Value) -> Ci {
    let Some(checks) = rollup.as_array().filter(|a| !a.is_empty()) else { return Ci::None };
    let mut pending = false;
    for c in checks.iter().filter(|c| c.is_object()) {
        let upper = |v: &Value| v.as_str().unwrap_or_default().to_ascii_uppercase();
        let status = upper(&c["status"]);
        let result = upper(if c["conclusion"].is_null() { &c["state"] } else { &c["conclusion"] });
        match result.as_str() {
            "FAILURE" | "ERROR" | "TIMED_OUT" | "CANCELLED" | "STARTUP_FAILURE" | "ACTION_REQUIRED" => return Ci::Failure,
            "PENDING" | "EXPECTED" | "" => pending = true,
            _ => pending |= !status.is_empty() && status != "COMPLETED",
        }
    }
    if pending { Ci::Pending } else { Ci::Success }
}

/// Entries of a gh list with a number and an https address.
fn list(json: &str) -> Vec<Value> {
    let all = serde_json::from_str::<Vec<Value>>(json).unwrap_or_default();
    all.into_iter().filter(|o| o["number"].as_u64().is_some_and(|n| n > 0) && o["url"].as_str().is_some_and(|u| u.starts_with("https://"))).collect()
}

pub fn parse_prs(json: &str) -> Vec<PrView> {
    list(json)
        .iter()
        .map(|o| PrView {
            number: o["number"].as_u64().unwrap_or(0),
            title: text(&o["title"], 200),
            url: text(&o["url"], 400),
            branch: text(&o["headRefName"], 100),
            author: text(&o["author"]["login"], 60),
            draft: o["isDraft"] == true,
            ci: ci_of(&o["statusCheckRollup"]),
            review: text(&o["reviewDecision"], 30),
        })
        .collect()
}

pub fn parse_issues(json: &str) -> Vec<IssueView> {
    list(json)
        .iter()
        .map(|o| IssueView {
            number: o["number"].as_u64().unwrap_or(0),
            title: text(&o["title"], 200),
            url: text(&o["url"], 400),
            author: text(&o["author"]["login"], 60),
            labels: o["labels"].as_array().into_iter().flatten().map(|l| text(&l["name"], 40)).filter(|l| !l.is_empty()).take(5).collect(),
        })
        .collect()
}

/// "owner/name" from a GitHub address.
pub fn repo_name(url: &str) -> String {
    let Some(at) = url.to_ascii_lowercase().find("github.com") else { return String::new() };
    let rest = url[at + 10..].trim_start_matches(['/', ':']);
    let rest = rest.strip_suffix('/').unwrap_or(rest);
    let rest = rest.strip_suffix(".git").unwrap_or(rest);
    let parts: Vec<&str> = rest.split('/').collect();
    if parts.len() == 2 && parts.iter().all(|p| !p.is_empty()) { rest.to_string() } else { String::new() }
}

pub async fn github_overview(dir: &Path) -> Result<Overview, String> {
    let url = remote_url(dir).await.filter(|u| forge_of(u) == Some(Forge::GitHub)).ok_or("This panel is only for repos on GitHub (origin remote).")?;
    let prs = ["pr", "list", "--state", "open", "--limit", "20", "--json", "number,title,url,headRefName,author,isDraft,statusCheckRollup,reviewDecision"];
    let issues = ["issue", "list", "--state", "open", "--limit", "20", "--json", "number,title,url,author,labels"];
    let (prs, issues) = tokio::join!(run("gh", &prs, dir), run("gh", &issues, dir));
    for r in [&prs, &issues] {
        match r.code {
            0 => {}
            127 => return Err(NO_GH.into()),
            _ => return Err(format!("gh failed: {}", cut16(told(r), 300).0)),
        }
    }
    Ok(Overview { repo: repo_name(&url), prs: parse_prs(&prs.stdout), issues: parse_issues(&issues.stdout) })
}
