//! Prompts that start a new session at a time of the day (`schedules.json`). The window opens the session.

use std::path::PathBuf;
use std::sync::LazyLock;

use chrono::{DateTime, Datelike, Days, Local, NaiveTime};
use nayaka_data::util::{Result, cut16, list, make_dir, now_ms, read_json, text, trim, write_pretty};
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use uuid::Uuid;

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Schedule {
    pub id: String,
    pub name: String,
    pub agent_id: String,
    pub cwd: String,
    pub prompt: String,
    /// "HH:MM", local time.
    pub time: String,
    /// 0 is Sunday.
    pub days: Vec<u8>,
    pub enabled: bool,
    /// Work in a separate copy.
    pub worktree: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_run: Option<i64>,
}

/// A schedule that was missed by more than this (the app was closed) is not run any more.
const CATCH_UP_MS: i64 = 60 * 60_000;

fn clock(time: &str) -> Option<NaiveTime> {
    static HM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9]{1,2}):([0-9]{2})$").expect("pattern"));
    let c = HM.captures(time)?;
    NaiveTime::from_hms_opt(c[1].parse().ok()?, c[2].parse().ok()?, 0)
}

/// The moment of this schedule on the day of `now`, in milliseconds.
fn slot(s: &Schedule, now: DateTime<Local>) -> Option<i64> {
    let day = now.weekday().num_days_from_sunday() as u8;
    let at = now.date_naive().and_time(clock(&s.time).filter(|_| s.days.contains(&day))?);
    // The clock jumps over this time (start of summer time): an hour later, like JavaScript.
    let at = at.and_local_timezone(Local).earliest().or_else(|| (at + chrono::Duration::hours(1)).and_local_timezone(Local).earliest())?;
    Some(at.timestamp_millis())
}

pub fn is_due(s: &Schedule, now: DateTime<Local>) -> bool {
    let t = now.timestamp_millis();
    s.enabled && slot(s, now).is_some_and(|at| at <= t && t - at < CATCH_UP_MS && s.last_run.unwrap_or(0) < at)
}

pub fn next_run(s: &Schedule, now: DateTime<Local>) -> Option<i64> {
    let free = |at: &i64| *at > now.timestamp_millis() && s.last_run.unwrap_or(0) < *at;
    (0..8).filter(|_| s.enabled).find_map(|i| slot(s, now.checked_add_days(Days::new(i))?).filter(free))
}

/// Name, agent, folder and prompt; webhooks have the same ones.
pub(crate) fn target(v: &Value, what: &str) -> Result<[String; 4]> {
    let own = |k: &str, max: usize, error: String| match cut16(trim(text(v, k).unwrap_or_default()), max) {
        "" => Err(error),
        t => Ok(t.to_owned()),
    };
    Ok([
        own("name", 80, format!("Enter a {what} name."))?,
        own("agentId", 80, "Pick an agent.".into())?,
        own("cwd", 1000, "Choose a working folder.".into())?,
        own("prompt", 20_000, "Enter a prompt for the agent.".into())?,
    ])
}

pub fn clean(v: &Value, id: Option<&str>) -> Result<Schedule> {
    let [name, agent_id, cwd, prompt] = target(v, "schedule")?;
    let time = clock(trim(text(v, "time").unwrap_or_default())).ok_or("Invalid time (e.g. 08:30).")?;
    let mut days: Vec<u8> = list(v, "days").iter().filter_map(Value::as_u64).filter(|d| *d <= 6).map(|d| d as u8).collect();
    days.sort();
    days.dedup();
    if days.is_empty() {
        return Err("Pick at least one day.".into());
    }
    Ok(Schedule {
        id: id.map_or_else(|| Uuid::new_v4().to_string(), Into::into),
        name,
        agent_id,
        cwd,
        prompt,
        time: time.format("%H:%M").to_string(),
        days,
        enabled: v["enabled"] != false,
        worktree: v["worktree"] == true,
        last_run: None,
    })
}

pub struct ScheduleStore {
    file: PathBuf,
    items: Vec<Schedule>,
}

impl ScheduleStore {
    pub fn new(file: PathBuf) -> Self {
        let all = read_json(&file).unwrap_or_default();
        // A broken one is left out.
        let one = |v: &Value| Some(Schedule { last_run: v["lastRun"].as_f64().map(|n| n as i64), ..clean(v, text(v, "id")).ok()? });
        ScheduleStore { file, items: all.as_array().into_iter().flatten().filter_map(one).collect() }
    }

    pub fn list(&self) -> &[Schedule] {
        &self.items
    }

    pub fn save(&mut self, v: &Value) -> Result<Schedule> {
        let old = self.items.iter().position(|s| Some(s.id.as_str()) == text(v, "id"));
        let mut s = clean(v, old.map(|i| self.items[i].id.as_str()))?;
        // Neither a new time nor a new schedule runs for a moment that has passed today.
        s.last_run = old.map_or(Some(now_ms() as i64), |i| self.items[i].last_run);
        match old {
            Some(i) => self.items[i] = s.clone(),
            None => self.items.push(s.clone()),
        }
        self.write()?;
        Ok(s)
    }

    pub fn remove(&mut self, id: &str) -> Result<()> {
        self.items.retain(|s| s.id != id);
        self.write()
    }

    /// Marks and returns the schedules that must run now.
    pub fn take_due(&mut self, now: DateTime<Local>) -> Vec<Schedule> {
        let due: Vec<Schedule> = self.items.iter_mut().filter(|s| is_due(s, now)).map(|s| {
            s.last_run = Some(now.timestamp_millis());
            s.clone()
        }).collect();
        if !due.is_empty() {
            let _ = self.write();
        }
        due
    }

    fn write(&self) -> Result<()> {
        if let Some(dir) = self.file.parent() {
            make_dir(dir)?;
        }
        write_pretty(&self.file, &self.items)
    }
}
