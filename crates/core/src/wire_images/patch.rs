//! RFC 6902 operations are relative to the last visible state on this socket.
use super::{Event, Snapshot, Value, CHANNEL_MESSAGE_BYTES};
use serde::Serialize;

#[derive(Default)]
pub(super) struct Baseline(Option<Box<Snapshot>>);

#[derive(Serialize)]
#[serde(tag = "op", rename_all = "lowercase")]
enum Op<'a, T = Value> {
    Add { path: String, value: &'a T },
    Remove { path: String },
    Replace { path: String, value: &'a T },
}

#[derive(Serialize)]
#[serde(tag = "type", rename = "state_patch")]
struct Patch<T> {
    patch: T,
}

impl Baseline {
    pub(super) fn encode(&mut self, mut event: Event) -> serde_json::Result<Option<String>> {
        let (Event::Welcome { state, .. } | Event::State { state }) = &mut event else {
            return serde_json::to_string(&event).map(Some);
        };
        for room in &mut state.channel.rooms {
            if !room.shows_picture() {
                room.picture = None;
            }
        }
        match event {
            Event::State { state } => {
                let text = frame(self.0.take(), &state)?;
                self.0 = Some(Box::new(state));
                Ok(text)
            }
            Event::Welcome { .. } => {
                let text = serde_json::to_string(&event)?;
                if let Event::Welcome { state, .. } = event {
                    self.0 = Some(Box::new(state));
                }
                Ok(Some(text))
            }
            _ => unreachable!(),
        }
    }
}

// Only materialize JSON trees for the parts that can differ. The wire types
// still own every field name, omission rule and future addition.
fn changed_fields(mut old: Box<Snapshot>, next: &Snapshot) -> serde_json::Result<(Value, Value)> {
    let mut new = next.clone();
    fn omit_same<T: PartialEq + Default>(a: &mut T, b: &mut T) {
        if a == b {
            *a = T::default();
            *b = T::default();
        }
    }
    omit_same(&mut old.channel.rooms, &mut new.channel.rooms);
    omit_same(&mut old.channel.icon, &mut new.channel.icon);
    omit_same(&mut old.users, &mut new.users);
    omit_same(&mut old.sessions, &mut new.sessions);
    omit_same(&mut old.publications, &mut new.publications);
    // Pausing one screen need not walk every viewer of every screen as JSON.
    // Only compare corresponding slots. A resized list may have a shifted tail.
    if old.publications.len() == new.publications.len() {
        for (a, b) in old.publications.iter_mut().zip(&mut new.publications) {
            omit_same(&mut a.audience, &mut b.audience);
        }
    }
    omit_same(&mut old.pairs, &mut new.pairs);
    omit_same(&mut old.voice, &mut new.voice);
    Ok((serde_json::to_value(old)?, serde_json::to_value(new)?))
}

fn frame(last: Option<Box<Snapshot>>, state: &Snapshot) -> serde_json::Result<Option<String>> {
    let previous = last.filter(|s| s.channel.id == state.channel.id);
    if previous.as_deref() == Some(state) {
        return Ok(None);
    }
    let full = serde_json::to_string(&Patch {
        patch: [Op::Replace {
            path: String::new(),
            value: state,
        }],
    })?;
    // Even a tiny change can grow the reconstructed snapshot past the wire limit.
    if full.len() > CHANNEL_MESSAGE_BYTES
        && serde_json::to_vec(state)?.len() > CHANNEL_MESSAGE_BYTES
    {
        return Err(serde::ser::Error::custom(
            "expanded channel state too large",
        ));
    }
    let Some(previous) = previous else {
        return Ok(Some(full));
    };
    let (old, new) = changed_fields(previous, state)?;
    let mut ops = Vec::new();
    diff(&old, &new, "", &mut ops);
    if ops.is_empty() {
        return Ok(None);
    }
    let delta = serde_json::to_string(&Patch { patch: ops })?;
    Ok(Some(if delta.len() < full.len() {
        delta
    } else {
        full
    }))
}

fn diff<'a>(old: &Value, new: &'a Value, path: &str, ops: &mut Vec<Op<'a>>) {
    match (old, new) {
        (Value::Object(a), Value::Object(b)) => {
            // Never ask a browser to traverse a prototype property.
            if ["__proto__", "prototype", "constructor"]
                .iter()
                .any(|k| a.get(*k) != b.get(*k))
            {
                ops.push(Op::Replace {
                    path: path.to_owned(),
                    value: new,
                });
                return;
            }
            let child = |key: &str| format!("{path}/{}", key.replace('~', "~0").replace('/', "~1"));
            for key in a.keys().filter(|key| !b.contains_key(*key)) {
                ops.push(Op::Remove { path: child(key) });
            }
            for (key, value) in b {
                match a.get(key) {
                    None => ops.push(Op::Add {
                        path: child(key),
                        value,
                    }),
                    Some(previous) if previous != value => diff(previous, value, &child(key), ops),
                    _ => {}
                }
            }
        }
        (Value::Array(a), Value::Array(b)) => {
            // Skip a common tail as well as the prefix. Inserting or removing one
            // member should not rewrite the rest of the directory.
            let prefix = a.iter().zip(b).take_while(|(x, y)| x == y).count();
            let suffix = a[prefix..]
                .iter()
                .rev()
                .zip(b[prefix..].iter().rev())
                .take_while(|(x, y)| x == y)
                .count();
            let end = a.len().min(b.len()) - suffix;
            for i in prefix..end {
                if a[i] != b[i] {
                    diff(&a[i], &b[i], &format!("{path}/{i}"), ops);
                }
            }
            for i in (end..a.len() - suffix).rev() {
                ops.push(Op::Remove {
                    path: format!("{path}/{i}"),
                });
            }
            for i in end..b.len() - suffix {
                ops.push(Op::Add {
                    path: format!("{path}/{i}"),
                    value: &b[i],
                });
            }
        }
        _ => ops.push(Op::Replace {
            path: path.to_owned(),
            value: new,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn paths_are_escaped_and_splices_preserve_a_common_tail() {
        let before = json!({"a~/b":[0,1,2,3]});
        let after = json!({"a~/b":[0,3]});
        let changes = |a: &Value, b: &Value| {
            let mut ops = Vec::new();
            diff(a, b, "", &mut ops);
            serde_json::to_value(ops).unwrap()
        };
        assert_eq!(
            changes(&before, &after),
            json!([
                {"op":"remove","path":"/a~0~1b/2"},{"op":"remove","path":"/a~0~1b/1"}
            ])
        );
        assert_eq!(
            changes(&after, &before),
            json!([
                {"op":"add","path":"/a~0~1b/1","value":1},{"op":"add","path":"/a~0~1b/2","value":2}
            ])
        );
        assert_eq!(
            changes(&json!([{}]), &json!([{"constructor":"x"}])),
            json!([{"op":"replace","path":"/0","value":{"constructor":"x"}}])
        );
    }
}
