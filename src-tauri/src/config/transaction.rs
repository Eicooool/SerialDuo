use super::*;
use crate::hub::text;

const ROLLBACK: &str = ".config-rollback";

pub(super) fn lock(dir: &Path) -> Result<fs::File> {
    let file = fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("migration.lock"))
        .map_err(err)?;
    file.lock().map_err(err)?;
    if dir.join(ROLLBACK).try_exists().map_err(err)? {
        restore(dir)?;
    }
    Ok(file)
}

// A surviving journal means the process exited between two file replacements.
fn restore(dir: &Path) -> Result<()> {
    let journal = dir.join(ROLLBACK);
    let old = load_json(&journal)?;
    for name in ["settings", "profiles", "commands", "logging"] {
        if let Some(bytes) = old.get(name).and_then(Value::as_str) {
            let path = dir.join(format!("{name}.json"));
            if fs::read(&path).ok().as_deref() != Some(bytes.as_bytes()) {
                write_file(&path, bytes.as_bytes()).map_err(err)?;
            }
        }
    }
    fs::remove_file(journal).map_err(err)
}

pub struct Pending {
    _lock: fs::File,
    dir: PathBuf,
    old: Value,
    files: Vec<(PathBuf, tempfile::NamedTempFile)>,
}

impl Pending {
    // The caller commits only after every open port accepts the candidate.
    pub fn commit(self) -> Result<()> {
        let multi = self.files.len() > 1;
        let journal = self.dir.join(ROLLBACK);
        if multi {
            write_file(&journal, &serde_json::to_vec(&self.old).map_err(err)?).map_err(err)?;
        }
        let result = (|| {
            for (path, temp) in self.files {
                temp.persist(path).map_err(err)?;
            }
            if multi {
                fs::remove_file(journal).map_err(err)?;
            }
            Ok(())
        })();
        if multi && result.is_err() {
            restore(&self.dir)?;
        }
        result
    }
}

pub fn update(root: &Path, op: &str, args: &Value) -> Result<(Shared, Value, Pending)> {
    let dir = root.join("config");
    let mut pending = Pending {
        _lock: lock(&dir)?,
        dir,
        old: json!({}),
        files: Vec::new(),
    };
    let mut cfg = read(&pending.dir)?;
    if op == "reload_config" {
        cfg.validate()?;
        return Ok((cfg, json!({"reloaded":true}), pending));
    }
    let reply = if op == "delete_profile" {
        cfg.validate()?;
        cfg.delete_profile(args)?
    } else {
        if op == "save_config_bundle" {
            for (key, value) in args.as_object().ok_or("Expected configuration object")? {
                if key != "port" {
                    cfg.set_section(key, value)?;
                }
            }
        } else {
            let key = op
                .strip_prefix("save_")
                .ok_or("Unknown configuration operation")?;
            cfg.set_section(key, &args[key])?;
        }
        cfg.validate()?;
        json!({"saved":true})
    };
    for (name, value) in cfg.files() {
        let path = pending.dir.join(format!("{name}.json"));
        let old = fs::read_to_string(&path).map_err(err)?;
        let new = serde_json::to_vec_pretty(value).map_err(err)?;
        if new != old.as_bytes() {
            let temp = stage(&path, |file| file.write_all(&new)).map_err(err)?;
            pending.old[name] = Value::String(old);
            pending.files.push((path, temp));
        }
    }
    Ok((cfg, reply, pending))
}

impl Shared {
    fn set_section(&mut self, key: &str, value: &Value) -> Result<()> {
        let dest = match key {
            "settings" => &mut self.settings,
            "logging" => &mut self.logging,
            "profiles" => self.profiles.get_mut(key).ok_or("Invalid profiles")?,
            "commands" => self.commands.get_mut(key).ok_or("Invalid commands")?,
            _ => return Err(format!("Unknown configuration section {key}")),
        };
        *dest = value.clone();
        Ok(())
    }

    fn delete_profile(&mut self, args: &Value) -> Result<Value> {
        let id = text(args, "profile_id", None).map_err(err)?;
        let delete = match text(args, "command_action", Some("unlink_to_global")).map_err(err)? {
            "unlink_to_global" => false,
            "delete" => true,
            _ => return Err("Unknown command_action".into()),
        };
        let profiles = self.profiles["profiles"].as_array_mut().unwrap();
        let index = profiles
            .iter()
            .position(|p| p["id"] == id)
            .ok_or("Unknown profile_id")?;
        profiles.remove(index);
        let mut affected = 0;
        self.commands["commands"]
            .as_array_mut()
            .unwrap()
            .retain_mut(|cmd| {
                if cmd["profile_id"] != id {
                    return true;
                }
                affected += 1;
                cmd["profile_id"] = Value::Null;
                !delete
            });
        Ok(json!({"deleted":id,"affected_commands":affected}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failed_second_replace_and_interrupted_commit_restore_original_files() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path();
        let dir = root.join("config");
        migrate(&root.join("app"), root, false).unwrap();
        let before = load(root).unwrap().bundle();
        let mut args = before.clone();
        args["settings"]["font_size"] = json!(18);
        args["logging"]["log_capacity_mib"] = json!(64);
        let (_, _, mut pending) = update(root, "save_config_bundle", &args).unwrap();
        assert_eq!(pending.files.len(), 2);
        pending.files[1].0 = dir.clone();
        assert!(pending.commit().is_err());
        assert!(!dir.join(ROLLBACK).exists());
        assert_eq!(load(root).unwrap().bundle(), before);

        let (_, _, mut pending) = update(root, "save_config_bundle", &args).unwrap();
        write_file(&dir.join(ROLLBACK), pending.old.to_string().as_bytes()).unwrap();
        let (path, temp) = pending.files.remove(0);
        temp.persist(path).unwrap();
        drop(pending);
        assert!(dir.join(ROLLBACK).exists());
        assert_eq!(load(root).unwrap().bundle(), before);
        assert!(!dir.join(ROLLBACK).exists());
    }
}
