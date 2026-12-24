//! Turns ACP updates into events for the window.

use nayaka_data::util::{list, text};
use serde_json::{Map, Value, json};

/// Made-up id for older agents that only send "modes", not configOptions.
pub const MODE_OPTION_ID: &str = "__mode";

/// An object without the keys that have no value, like `undefined` in the Electron version.
pub fn object(pairs: &[(&str, &Value)]) -> Value {
    pairs.iter().filter(|(_, v)| !v.is_null()).map(|(k, v)| (k.to_string(), (*v).clone())).collect::<Map<_, _>>().into()
}

fn choice(o: &Value, group: &Value) -> Value {
    object(&[("value", &o["value"]), ("name", &o["name"]), ("description", &o["description"]), ("group", group)])
}

/// configOptions in the simple form the window uses (groups flattened).
pub fn config_views(options: &Value) -> Vec<Value> {
    let view = |o: &Value| {
        let mut v = object(&[("id", &o["id"]), ("name", &o["name"]), ("description", &o["description"]), ("category", &o["category"])]);
        let boolean = o["type"] == "boolean";
        v["type"] = if boolean { "boolean" } else { "select" }.into();
        v["currentValue"] = o["currentValue"].clone();
        let flat = list(o, "options").iter().filter(|_| !boolean).flat_map(|item| match item.get("group") {
            Some(_) => list(item, "options").iter().map(|x| choice(x, &item["name"])).collect(),
            None => vec![choice(item, &Value::Null)],
        });
        v["options"] = flat.collect();
        v
    };
    options.as_array().into_iter().flatten().map(view).collect()
}

pub fn modes_view(modes: &Value) -> Value {
    let options: Vec<Value> =
        list(modes, "availableModes").iter().map(|m| object(&[("value", &m["id"]), ("name", &m["name"]), ("description", &m["description"])])).collect();
    json!({ "id": MODE_OPTION_ID, "name": "Mode", "category": "mode", "type": "select", "currentValue": modes["currentModeId"], "options": options })
}

/// One `session/update` as an event, or None for kinds the window does not show.
pub fn map_update(u: &Value) -> Option<Value> {
    let message = |role: &str| {
        let c = &u["content"];
        let shown = if c["type"] == "text" { text(c, "text").unwrap_or_default().to_owned() } else { format!("[{}]", text(c, "type").unwrap_or_default()) };
        json!({ "kind": "message", "role": role, "text": shown })
    };
    Some(match text(u, "sessionUpdate")? {
        "agent_message_chunk" => message("agent"),
        "agent_thought_chunk" => message("thought"),
        "user_message_chunk" => message("user"),
        "tool_call" | "tool_call_update" => {
            object(&[("kind", &"tool".into()), ("toolCallId", &u["toolCallId"]), ("title", &u["title"]), ("status", &u["status"]), ("toolKind", &u["kind"])])
        }
        "plan" => {
            let entries: Vec<Value> = list(u, "entries").iter().map(|e| json!({ "content": e["content"], "status": e["status"] })).collect();
            json!({ "kind": "plan", "entries": entries })
        }
        "config_option_update" => json!({ "kind": "config", "options": config_views(&u["configOptions"]) }),
        "available_commands_update" => {
            let view = |c: &Value| {
                let hint = c["input"].get("hint").filter(|h| **h != "").unwrap_or(&Value::Null);
                object(&[("name", &c["name"]), ("description", &c["description"]), ("hint", hint)])
            };
            json!({ "kind": "commands", "commands": list(u, "availableCommands").iter().map(view).collect::<Vec<_>>() })
        }
        "usage_update" => {
            let cost = u.get("cost").filter(|c| c.is_object()).map_or(Value::Null, |c| json!({ "amount": c["amount"], "currency": c["currency"] }));
            json!({ "kind": "usage", "usage": object(&[("used", &u["used"]), ("size", &u["size"]), ("cost", &cost)]) })
        }
        _ => return None,
    })
}
