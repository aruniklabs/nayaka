//! Cost and tokens per agent per day (`costs.json`). Agents report totals of a session; the step since the report
//! before it is what counts.

use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};

use chrono::{Days, Local, NaiveDate};
use indexmap::IndexMap;
use nayaka_data::util::{Result, make_dir, parse_jsonc, read, read_json, text, whole, with_suffix, write_atomic};
use regex::Regex;
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::agent_usage::{MeasuredDay, Usage};

const KEEP_DAYS: usize = 31;
const SHOW_DAYS: usize = 14;
/// A source is forgotten after this many days without a report.
const PRUNE_REPORTS_DAYS: u64 = 90;

pub type Today = Arc<dyn Fn() -> NaiveDate + Send + Sync>;

/// Writes 5.0 as 5, like JavaScript.
fn number<S: serde::Serializer>(n: &f64, s: S) -> std::result::Result<S::Ok, S::Error> {
    whole(&Value::from(*n)).serialize(s)
}
fn some_number<S: serde::Serializer>(n: &Option<f64>, s: S) -> std::result::Result<S::Ok, S::Error> {
    n.map(|n| whole(&Value::from(n))).serialize(s)
}
fn numbers<S: serde::Serializer>(all: &IndexMap<String, f64>, s: S) -> std::result::Result<S::Ok, S::Error> {
    s.collect_map(all.iter().map(|(k, n)| (k, whole(&Value::from(*n)))))
}
fn zero(n: &f64) -> bool {
    *n == 0.0
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Line {
    #[serde(serialize_with = "numbers")]
    costs: IndexMap<String, f64>,
    #[serde(serialize_with = "number")]
    tokens: f64,
    prompts: u64,
    /// Tokens taken from the size of the context, for agents that never report their tokens.
    #[serde(serialize_with = "number", skip_serializing_if = "zero")]
    ctx_tokens: f64,
    /// The parts of `tokens`: input without cache, output, cache reads.
    #[serde(serialize_with = "some_number", skip_serializing_if = "Option::is_none")]
    input: Option<f64>,
    #[serde(serialize_with = "some_number", skip_serializing_if = "Option::is_none")]
    output: Option<f64>,
    #[serde(serialize_with = "some_number", skip_serializing_if = "Option::is_none")]
    cached: Option<f64>,
}

/// Last totals of one source (session and group member). Saved, so a restart goes on counting from here.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Report {
    #[serde(serialize_with = "number")]
    cost: f64,
    currency: String,
    #[serde(serialize_with = "number")]
    tokens: f64,
    saw_tokens: bool,
    #[serde(serialize_with = "number")]
    used: f64,
    #[serde(serialize_with = "number")]
    input: f64,
    #[serde(serialize_with = "number")]
    output: f64,
    #[serde(serialize_with = "number")]
    cached: f64,
    at: String,
}

/// Rough US dollars per 1M tokens for agents that report tokens but no cost: the list input price of their default
/// model as of 2026 (gpt-5-codex, gemini-3-pro, deepseek-chat). OpenCode and Pi run whatever the user chose, so they
/// have none. `"rates": { "opencode": 0.5 }` in costs.json overrides.
fn default_rate(agent: &str) -> Option<f64> {
    price(agent).map(|p| p.0)
}

/// List prices per 1M tokens: input, output, cache read.
fn price(agent: &str) -> Option<(f64, f64, f64)> {
    match agent {
        "codex" => Some((1.25, 10.0, 0.125)),
        "antigravity" => Some((2.0, 12.0, 0.2)),
        "deepseek" => Some((0.28, 0.42, 0.028)),
        _ => None,
    }
}

/// Usage that is recorded outside this tracker.
#[derive(Default)]
pub struct External {
    /// The local model router, all of its clients.
    pub router: Usage,
    /// Logs of the agents themselves; they replace the token numbers of the tracker.
    pub agents: IndexMap<String, Usage>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CostLine {
    pub agent: String,
    #[serde(serialize_with = "numbers")]
    pub costs: IndexMap<String, f64>,
    #[serde(serialize_with = "number")]
    pub tokens: f64,
    pub prompts: u64,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub tokens_approx: bool,
    #[serde(serialize_with = "some_number", skip_serializing_if = "Option::is_none")]
    pub est_usd: Option<f64>,
    #[serde(serialize_with = "some_number", skip_serializing_if = "Option::is_none")]
    pub rate: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local: Option<String>,
    #[serde(serialize_with = "some_number", skip_serializing_if = "Option::is_none")]
    pub input: Option<f64>,
    #[serde(serialize_with = "some_number", skip_serializing_if = "Option::is_none")]
    pub output: Option<f64>,
    #[serde(serialize_with = "some_number", skip_serializing_if = "Option::is_none")]
    pub cached: Option<f64>,
    #[serde(serialize_with = "some_number", skip_serializing_if = "Option::is_none")]
    pub measured_usd: Option<f64>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub router: bool,
}

impl CostLine {
    pub fn usd(&self) -> f64 {
        self.costs.get("USD").copied().unwrap_or(0.0)
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct CostDay {
    pub date: String,
    pub lines: Vec<CostLine>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CostView {
    pub days: Vec<CostDay>,
    pub budget: Option<f64>,
    #[serde(serialize_with = "number")]
    pub today_usd: f64,
    #[serde(serialize_with = "number")]
    pub today_tokens: f64,
    #[serde(serialize_with = "number")]
    pub today_est_usd: f64,
    #[serde(serialize_with = "some_number", skip_serializing_if = "Option::is_none")]
    pub today_measured_usd: Option<f64>,
}

fn local_url(v: &Value) -> Option<String> {
    static LOCAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:|/|$)").expect("pattern"));
    v.as_str().filter(|u| LOCAL.is_match(u)).map(Into::into)
}

/// Agents whose default model runs on this computer: agent and address. Only the default model is looked at; a session
/// that uses another one still shows "local".
pub fn detect_local_agents(home: &Path) -> IndexMap<String, String> {
    static MODEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"(?m)^\s*model:\s*"?([^"\n]+)"?\s*$"#).expect("pattern"));
    let json = |file: &str| read(&home.join(file)).ok().and_then(|t| parse_jsonc(&t).ok());
    let mut out = IndexMap::new();
    let pi = json(".pi/agent/settings.json").and_then(|s| text(&s, "defaultProvider").map(str::to_owned));
    if let Some(url) = pi.and_then(|p| local_url(&json(".pi/agent/models.json")?["providers"][&p]["baseUrl"])) {
        out.insert("pi".into(), url);
    }
    let open = json(".config/opencode/opencode.jsonc").or_else(|| json(".config/opencode/opencode.json"));
    let provider = |v: &Value| text(v, "model").and_then(|m| m.split('/').next()).map(str::to_owned);
    if let Some(url) = open.and_then(|v| local_url(&v["provider"][&provider(&v)?]["options"]["baseURL"])) {
        out.insert("opencode".into(), url);
    }
    // DeepSeek Harness keeps its address next to its key, which is never read. A model that is not from DeepSeek only
    // exists on another server.
    let profile = read(&home.join(".dsh/profiles/acp/cordis.patch.yml")).unwrap_or_default();
    if let Some(model) = MODEL.captures(&profile).map(|c| c[1].trim().to_owned()).filter(|m| !m.is_empty() && !m.starts_with("deepseek-")) {
        out.insert("deepseek".into(), format!("a custom endpoint (model {model})"));
    }
    out
}

fn date(d: NaiveDate) -> String {
    d.format("%Y-%m-%d").to_string()
}

fn num(v: &Value) -> f64 {
    v.as_f64().unwrap_or(0.0)
}

fn step(now: f64, before: f64) -> f64 {
    if now >= before { now - before } else { now }
}

fn read_line(v: &Value) -> Line {
    let part = |k: &str| v.get(k).and_then(Value::as_f64);
    let costs = v["costs"].as_object().into_iter().flatten().filter_map(|(k, n)| Some((k.clone(), n.as_f64()?))).collect();
    Line {
        costs,
        tokens: num(&v["tokens"]),
        prompts: num(&v["prompts"]) as u64,
        ctx_tokens: num(&v["ctxTokens"]),
        input: part("input"),
        output: part("output"),
        cached: part("cached"),
    }
}

fn read_report(v: &Value, today: &str) -> Option<Report> {
    v.as_object()?;
    let own = |k: &str| text(v, k).map(str::to_owned);
    let r = Report {
        cost: num(&v["cost"]),
        currency: own("currency").unwrap_or_default(),
        tokens: num(&v["tokens"]),
        saw_tokens: v["sawTokens"] == true,
        used: num(&v["used"]),
        input: num(&v["input"]),
        output: num(&v["output"]),
        cached: num(&v["cached"]),
        at: own("at").unwrap_or(today.into()),
    };
    // A negative total would count the next report as a new session, and a cost without a currency has nothing to match.
    let negative = [r.cost, r.tokens, r.used, r.input, r.output, r.cached].iter().any(|n| *n < 0.0);
    (!negative && (r.cost == 0.0 || !r.currency.is_empty())).then_some(r)
}

pub struct CostTracker {
    file: PathBuf,
    today: Today,
    local: IndexMap<String, String>,
    days: IndexMap<String, IndexMap<String, Line>>,
    budget: Option<f64>,
    rates: IndexMap<String, f64>,
    reports: IndexMap<String, Report>,
    dirty: bool,
}

impl CostTracker {
    pub fn new(file: PathBuf, home: &Path) -> Self {
        Self::with(file, Arc::new(|| Local::now().date_naive()), detect_local_agents(home))
    }

    /// `local`: agents from [`detect_local_agents`].
    pub fn with(file: PathBuf, today: Today, local: IndexMap<String, String>) -> Self {
        // A broken file counts as empty and is replaced by the next save.
        let v = read_json(&file).unwrap_or_default();
        let now = date(today());
        let entries = |k: &str| v[k].as_object().cloned().unwrap_or_default().into_iter();
        let days = entries("days")
            .filter_map(|(d, all)| Some((d, all.as_object()?.iter().filter(|(_, l)| l.is_object()).map(|(a, l)| (a.clone(), read_line(l))).collect())))
            .collect();
        let mut me = CostTracker {
            days,
            budget: v["budget"].as_f64().filter(|b| *b > 0.0),
            rates: entries("rates").filter_map(|(a, r)| Some((a, r.as_f64().filter(|r| *r >= 0.0)?))).collect(),
            reports: entries("reports").filter_map(|(k, r)| Some((k, read_report(&r, &now)?))).collect(),
            file,
            today,
            local,
            dirty: false,
        };
        me.apply_corrections();
        me
    }

    fn now(&self) -> String {
        date((self.today)())
    }

    /// `costs-corrections.json` next to costs.json, `{ "YYYY-MM-DD": { agent: { USD: amount } } }`, replaces the cost of
    /// past days once and is then renamed. Editing costs.json itself would be undone by the next save.
    fn apply_corrections(&mut self) {
        let file = self.file.with_file_name("costs-corrections.json");
        if !file.exists() {
            return;
        }
        let fixes = read(&file).ok().and_then(|t| parse_jsonc(&t).ok());
        let today = self.now();
        for (day, agents) in fixes.iter().filter_map(Value::as_object).flatten().filter(|(d, _)| **d < today) {
            for (agent, costs) in agents.as_object().into_iter().flatten() {
                let good: IndexMap<String, f64> =
                    costs.as_object().into_iter().flatten().filter_map(|(c, n)| Some((c.clone(), n.as_f64().filter(|n| *n >= 0.0)?))).collect();
                if let Some(line) = self.days.get_mut(day).and_then(|d| d.get_mut(agent)).filter(|_| !good.is_empty()) {
                    line.costs = good;
                    self.dirty = true;
                }
            }
        }
        // When it cannot be saved, the corrections are read again at the next start.
        if self.save().is_ok() {
            let _ = std::fs::rename(&file, with_suffix(&file, if fixes.is_some() { ".applied" } else { ".invalid" }));
        }
    }

    fn line(&mut self, agent: &str) -> &mut Line {
        let now = self.now();
        self.days.entry(now).or_default().entry(agent.into()).or_default()
    }

    fn remember(&mut self, source: &str, r: Report) {
        let at = self.now();
        self.reports.insert(source.into(), Report { at, ..r });
        self.dirty = true;
    }

    /// Every "usage", "tokens" and "turn_end" event. `source` is "session:member".
    pub fn observe(&mut self, source: &str, agent: &str, event: &Value) {
        let prev = self.reports.get(source).cloned().unwrap_or_default();
        match text(event, "kind").unwrap_or_default() {
            "usage" => {
                let u = &event["usage"];
                let used = u["used"].as_f64().filter(|n| *n > 0.0).unwrap_or(prev.used);
                if !u["cost"].is_object() {
                    return self.remember(source, Report { used, ..prev });
                }
                let Some(amount) = u["cost"]["amount"].as_f64().filter(|a| *a >= 0.0) else { return };
                let currency = text(&u["cost"], "currency").unwrap_or_default().to_owned();
                // Another currency or a lower number is a new session of the agent.
                let delta = if prev.currency == currency { step(amount, prev.cost) } else { amount };
                self.remember(source, Report { used, cost: amount, currency: currency.clone(), ..prev });
                if delta > 0.0 || amount == 0.0 {
                    *self.line(agent).costs.entry(currency).or_default() += delta;
                }
            }
            "tokens" => {
                let t = |k: &str| num(&event["tokens"][k]);
                let (total, output, cached) = (t("total"), t("output"), t("cachedRead"));
                // Agents count cache reads as input; without them the three parts add up.
                let input = (t("input") - cached).max(0.0);
                let (delta, i, o, c) = (step(total, prev.tokens), step(input, prev.input), step(output, prev.output), step(cached, prev.cached));
                self.remember(source, Report { tokens: total, saw_tokens: true, input, output, cached, ..prev });
                if delta > 0.0 || i + o + c > 0.0 {
                    let l = self.line(agent);
                    l.tokens += delta;
                    *l.input.get_or_insert_default() += i;
                    *l.output.get_or_insert_default() += o;
                    *l.cached.get_or_insert_default() += c;
                }
            }
            "turn_end" => {
                let l = self.line(agent);
                l.prompts += 1;
                // The context at the end of a turn is about what the last request sent: a lower bound for agents that
                // report nothing else.
                if !prev.saw_tokens {
                    l.ctx_tokens += prev.used;
                }
                self.dirty = true;
            }
            _ => {}
        }
    }

    /// Drops "session:member", or a whole session.
    pub fn forget(&mut self, source: &str) {
        let (before, members) = (self.reports.len(), format!("{source}:"));
        self.reports.retain(|k, _| k != source && !k.starts_with(&members));
        self.dirty |= self.reports.len() != before;
    }

    pub fn set_budget(&mut self, daily: Option<f64>) -> Result<()> {
        if daily.is_some_and(|d| !(d > 0.0 && d <= 100_000.0)) {
            return Err("The daily limit must be a number above 0.".into());
        }
        self.budget = daily;
        self.dirty = true;
        self.save()
    }

    pub fn budget(&self) -> Option<f64> {
        self.budget
    }

    fn view_line(&self, agent: &str, l: &Line, log: Option<&MeasuredDay>) -> CostLine {
        let mut out = CostLine { agent: agent.into(), costs: l.costs.clone(), tokens: l.tokens + l.ctx_tokens, prompts: l.prompts, ..Default::default() };
        if let Some(m) = log {
            (out.input, out.output, out.cached) = (Some(m.input), Some(m.output), Some(m.cached));
            out.tokens = m.input + m.output + m.cached;
        } else {
            out.tokens_approx = l.ctx_tokens > 0.0;
            let part = |n: Option<f64>| n.unwrap_or(0.0);
            if part(l.input) + part(l.output) + part(l.cached) > 0.0 {
                (out.input, out.output, out.cached) = (Some(part(l.input)), Some(part(l.output)), Some(part(l.cached)));
            }
        }
        // What the agent reported is never topped up with an estimate.
        let local = self.local.get(agent);
        if !l.costs.is_empty() || (out.tokens == 0.0 && local.is_none()) {
            return out;
        }
        let own = self.rates.get(agent).copied();
        match (own, local, price(agent), out.input) {
            (None, Some(url), ..) => out.local = Some(url.clone()),
            (None, None, Some((i, o, c)), Some(input)) if !out.tokens_approx => {
                out.measured_usd = Some((input * i + out.output.unwrap_or(0.0) * o + out.cached.unwrap_or(0.0) * c) / 1e6);
            }
            _ => {
                if let Some(rate) = own.or_else(|| default_rate(agent)).filter(|_| out.tokens > 0.0) {
                    out.est_usd = Some(out.tokens / 1e6 * rate);
                    out.rate = Some(rate);
                }
            }
        }
        out
    }

    fn lines(&self, day: &str, ext: &External) -> Vec<CostLine> {
        let own = self.days.get(day);
        let mut out: Vec<CostLine> =
            own.into_iter().flatten().map(|(a, l)| self.view_line(a, l, ext.agents.get(a).and_then(|h| h.get(day)))).collect();
        for (agent, history) in &ext.agents {
            if let Some(log) = history.get(day).filter(|_| !own.is_some_and(|d| d.contains_key(agent))) {
                out.push(self.view_line(agent, &Line { prompts: log.requests, ..Default::default() }, Some(log)));
            }
        }
        if let Some(r) = ext.router.get(day).filter(|r| r.requests > 0 || r.input > 0.0 || r.output > 0.0 || r.cost.is_some()) {
            out.push(CostLine {
                agent: "router".into(),
                router: true,
                tokens: r.input + r.output,
                prompts: r.requests,
                input: Some((r.input - r.cached).max(0.0)),
                output: Some(r.output),
                cached: Some(r.cached),
                measured_usd: r.cost,
                ..Default::default()
            });
        }
        let usd = |l: &CostLine| l.usd() + l.measured_usd.unwrap_or(0.0) + l.est_usd.unwrap_or(0.0);
        out.sort_by(|a, b| usd(b).total_cmp(&usd(a)).then(b.tokens.total_cmp(&a.tokens)));
        out
    }

    /// Only what agents reported: an estimate never reaches the daily limit.
    pub fn today_usd(&self) -> f64 {
        self.days.get(&self.now()).into_iter().flat_map(|d| d.values()).filter_map(|l| l.costs.get("USD")).sum()
    }

    /// The cost of today and the limit, once the limit is reached.
    pub fn over_budget(&self) -> Option<(f64, f64)> {
        let (today, budget) = (self.today_usd(), self.budget?);
        (today >= budget).then_some((today, budget))
    }

    /// The lines of today, for the automatic choice of an agent.
    pub fn today_lines(&self) -> Vec<CostLine> {
        self.lines(&self.now(), &External::default())
    }

    pub fn view(&self, ext: &External) -> CostView {
        let mut dates: Vec<&String> = self.days.keys().chain(ext.router.keys()).chain(ext.agents.values().flat_map(|h| h.keys())).collect();
        dates.sort();
        dates.dedup();
        let days = dates.iter().rev().take(SHOW_DAYS).map(|d| CostDay { date: d.to_string(), lines: self.lines(d, ext) }).collect();
        let today = self.lines(&self.now(), ext);
        // The tokens of the router are the tokens its clients already count, and a list price is not a bill.
        let agents = || today.iter().filter(|l| !l.router);
        CostView {
            days,
            budget: self.budget,
            today_usd: self.today_usd(),
            today_tokens: agents().map(|l| l.tokens).sum(),
            today_est_usd: agents().map(|l| l.est_usd.unwrap_or(0.0) + l.measured_usd.unwrap_or(0.0)).sum(),
            today_measured_usd: today.iter().find(|l| l.router).and_then(|l| l.measured_usd),
        }
    }

    pub fn save(&mut self) -> Result<()> {
        if !self.dirty {
            return Ok(());
        }
        let mut keep: Vec<String> = self.days.keys().cloned().collect();
        keep.sort();
        let old = keep.len().saturating_sub(KEEP_DAYS);
        self.days.retain(|d, _| !keep[..old].contains(d));
        let cutoff = (self.today)().checked_sub_days(Days::new(PRUNE_REPORTS_DAYS)).map(date).unwrap_or_default();
        let reports: Map<String, Value> = self.reports.iter().filter(|(_, r)| r.at >= cutoff).map(|(k, r)| (k.clone(), json!(r))).collect();
        let mut out = json!({ "days": self.days, "budget": self.budget.map(|b| whole(&b.into())) });
        if !self.rates.is_empty() {
            out["rates"] = json!(self.rates);
        }
        if !reports.is_empty() {
            out["reports"] = reports.into();
        }
        if let Some(dir) = self.file.parent() {
            make_dir(dir)?;
        }
        write_atomic(&self.file, out.to_string().as_bytes())?;
        self.dirty = false;
        Ok(())
    }
}
