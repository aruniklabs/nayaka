//! Which agent of a group answers in automatic mode: a rule with a matching keyword, else a fallback (`router.json`).

use std::path::PathBuf;

use nayaka_agents::group::Candidate;
use nayaka_data::util::{Result, cut16, list, make_dir, read_json, text, trim, write_pretty};
use regex::RegexBuilder;
use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

const AGENTS: [&str; 4] = ["claude", "codex", "antigravity", "opencode"];
const MAX_RULES: usize = 40;
const MAX_KEYWORDS: usize = 30;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Rule {
    pub id: String,
    pub keywords: Vec<String>,
    pub agent: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Config {
    pub rules: Vec<Rule>,
    /// "cheapest", "lead" or "rotate".
    pub fallback: String,
}

impl Default for Config {
    fn default() -> Self {
        let rule = |id: &str, words: &[&str], agent: &str| Rule { id: id.into(), keywords: words.iter().map(|w| w.to_string()).collect(), agent: agent.into() };
        Config {
            rules: vec![
                rule("review", &["review", "audit", "find bug", "check code"], "codex"),
                rule("appearance", &["appearance", "design", "ui", "css", "layout"], "claude"),
                rule("explain", &["explain", "summarize", "docs", "documentation"], "antigravity"),
            ],
            fallback: "cheapest".into(),
        }
    }
}

/// Only whole words: "ui" is not in "guide".
fn matches(message: &str, keyword: &str) -> bool {
    let k = trim(keyword);
    let word = format!(r"(^|[^\p{{L}}\p{{N}}]){}($|[^\p{{L}}\p{{N}}])", regex::escape(k));
    !k.is_empty() && RegexBuilder::new(&word).case_insensitive(true).build().is_ok_and(|r| r.is_match(message))
}

/// `spent`: cost and tokens of an agent today. Returns the member and the reason.
pub fn route(message: &str, all: &[Candidate], config: &Config, spent: impl Fn(&str) -> (f64, f64), lead: Option<&str>, last: Option<&str>) -> Option<(String, String)> {
    let first = all.first()?;
    for rule in &config.rules {
        if let Some(word) = rule.keywords.iter().find(|k| matches(message, k))
            && let Some(c) = all.iter().find(|c| c.agent_id == rule.agent)
        {
            return Some((c.id.clone(), format!("keyword \"{}\" matched the rule for {}", trim(word), c.name)));
        }
    }
    let member = |id: Option<&str>| all.iter().position(|c| Some(c.id.as_str()) == id);
    Some(match config.fallback.as_str() {
        "lead" => {
            let c = member(lead).map_or(first, |i| &all[i]);
            (c.id.clone(), format!("no rule matched, so {} is the group's doer", c.name))
        }
        "rotate" => (all[member(last).map_or(0, |i| (i + 1) % all.len())].id.clone(), "no rule matched, so taking turns".into()),
        _ => {
            let any = all.iter().any(|c| spent(&c.agent_id).0 > 0.0);
            let key = |c: &Candidate| if any { spent(&c.agent_id).0 } else { spent(&c.agent_id).1 };
            let c = all.iter().min_by(|a, b| key(a).total_cmp(&key(b)))?;
            (c.id.clone(), format!("no rule matched, so {}, with the lowest {} today", c.name, if any { "cost" } else { "token usage" }))
        }
    })
}

pub fn clean(v: &Value) -> Result<Config> {
    let rules = v["rules"].as_array().ok_or("Invalid router configuration.")?;
    if rules.len() > MAX_RULES {
        return Err(format!("At most {MAX_RULES} rules."));
    }
    let rules = rules.iter().map(|r| {
        let agent = text(r, "agent").filter(|a| AGENTS.contains(a)).ok_or("Unknown agent in rule.")?;
        let words = list(r, "keywords").iter().filter_map(Value::as_str).map(|k| cut16(trim(k), 60).to_owned());
        let keywords: Vec<String> = words.filter(|k| !k.is_empty()).take(MAX_KEYWORDS).collect();
        if keywords.is_empty() {
            return Err("Each rule needs at least one keyword.".into());
        }
        let id = text(r, "id").filter(|i| !i.is_empty()).map_or_else(|| Uuid::new_v4().to_string(), |i| cut16(i, 64).into());
        Ok(Rule { id, keywords, agent: agent.into() })
    });
    let fallback = text(v, "fallback").filter(|f| ["lead", "rotate"].contains(f)).unwrap_or("cheapest");
    Ok(Config { rules: rules.collect::<Result<_>>()?, fallback: fallback.into() })
}

pub struct RouterStore {
    file: PathBuf,
    config: Config,
}

impl RouterStore {
    pub fn new(file: PathBuf) -> Self {
        let config = read_json(&file).and_then(|v| clean(&v)).unwrap_or_default();
        RouterStore { file, config }
    }
    pub fn get(&self) -> &Config {
        &self.config
    }
    pub fn set(&mut self, v: &Value) -> Result<&Config> {
        let next = clean(v)?;
        if let Some(dir) = self.file.parent() {
            make_dir(dir)?;
        }
        write_pretty(&self.file, &next)?;
        self.config = next;
        Ok(&self.config)
    }
}
