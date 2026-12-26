//! Local site permission and its data namespace. Domain credentials stay in memory.
use crate::web::origin;
use super::cloudflared::Cooldown;
use anyhow::{bail, Result};
use piik_core::storage::sqlite as sqlite_store;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction, TransactionBehavior};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, num::NonZeroU16, path::Path};
use std::time::{Duration, SystemTime};
use tokio::time::Instant;
use uuid::Uuid;

pub(super) struct Sites(Connection);

#[derive(Deserialize, Serialize)]
struct SavedCooldown {
    attempt: u64,
    saved: SystemTime,
    remaining: Duration,
    #[serde(default)]
    manual_remaining: Option<Duration>,
}

impl SavedCooldown {
    fn restore(self, wall: SystemTime, now: Instant) -> Option<Cooldown> {
        // A clock correction cannot extend the wait beyond its original window.
        let elapsed = wall.duration_since(self.saved).unwrap_or_default();
        let remaining = self.remaining.checked_sub(elapsed)?;
        if remaining.is_zero() || self.attempt == 0 || self.attempt == u64::MAX {
            return None;
        }
        // Older records only know the automatic deadline, which may include Retry-After.
        let manual = self.manual_remaining.unwrap_or(self.remaining).saturating_sub(elapsed);
        Some(Cooldown {
            attempt: self.attempt,
            retry_at: now.checked_add(remaining)?,
            manual_at: now.checked_add(manual.min(remaining))?,
        })
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum QuitPreference {
    #[default]
    Ask,
    Background,
    Quit,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DefaultProfile {
    pub name: String,
    pub avatar: Option<String>,
}

#[derive(PartialEq, Serialize)]
pub(super) struct Bookmark {
    pub id: Uuid,
    pub origin: String,
    pub name: String,
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "camelCase")]
pub(super) enum StartupIntent {
    #[default]
    None,
    External(String),
    /// This device's own site, started as its publication record says.
    Owned,
}

// Approval covers room hosting and device capture. A narrower saved consent
// must be approved again; its room-data namespace remains the same.
const APPROVAL_SCOPE: i64 = 2;
pub(super) const FORMAT_VERSION: u32 = 1;

#[derive(Deserialize, Serialize)]
struct LocalNamespace {
    namespace: Uuid,
}

impl Sites {
    // The database key stays stable across the public rename, including pending revocations.
    pub fn tunnel(&self, server: &str) -> Result<Option<super::tunnel::Registration>> {
        let value: Option<String> = self.0.query_row(
            "SELECT value FROM app_setting WHERE key=?1",
            [format!("relay:{server}")], |row| row.get(0),
        ).optional()?;
        value.map(|text| Ok(serde_json::from_str(&text)?)).transpose()
    }

    pub fn pending_retirements(&self) -> Result<Vec<(String, super::tunnel::Registration)>> {
        let mut query = self.0.prepare(
            "SELECT substr(key, instr(key, ':') + 1), value
             FROM app_setting WHERE key GLOB 'relay:*'",
        )?;
        let mut rows = query.query([])?;
        let mut pending = Vec::new();
        while let Some(row) = rows.next()? {
            if let Ok(record @ super::tunnel::Registration::Owned { retiring: true, .. }) =
                serde_json::from_str(&row.get::<_, String>(1)?)
            {
                pending.push((row.get(0)?, record));
            }
        }
        Ok(pending)
    }

    pub fn set_tunnel(&self, server: &str, record: &super::tunnel::Registration) -> Result<()> {
        self.0.execute(
            "INSERT INTO app_setting(key,value) VALUES(?1,?2)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![format!("relay:{server}"), serde_json::to_string(record)?],
        )?;
        Ok(())
    }

    pub fn tunnel_cooldown(&self) -> Result<Option<Cooldown>> {
        let saved: Option<String> = self.0.query_row(
            "SELECT value FROM app_setting WHERE key='tunnel_cooldown'", [], |row| row.get(0),
        ).optional()?;
        let Some(saved) = saved else { return Ok(None) };
        let cooldown: SavedCooldown = serde_json::from_str(&saved)?;
        Ok(cooldown.restore(SystemTime::now(), Instant::now()))
    }

    pub fn set_tunnel_cooldown(&self, cooldown: Option<Cooldown>) -> Result<()> {
        let Some(cooldown) = cooldown else {
            self.0.execute("DELETE FROM app_setting WHERE key='tunnel_cooldown'", [])?;
            return Ok(());
        };
        let now = Instant::now();
        let saved = SavedCooldown {
            attempt: cooldown.attempt,
            remaining: cooldown.retry_at.saturating_duration_since(now),
            manual_remaining: Some(cooldown.manual_at.saturating_duration_since(now)),
            saved: SystemTime::now(),
        };
        self.0.execute(
            "INSERT INTO app_setting(key,value) VALUES('tunnel_cooldown',?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value", [serde_json::to_string(&saved)?],
        )?;
        Ok(())
    }

    pub fn quit_preference(&self) -> Result<QuitPreference> {
        let saved: Option<String> = self.0.query_row(
            "SELECT value FROM app_setting WHERE key='quit_preference'", [], |row| row.get(0),
        ).optional()?;
        Ok(saved.map(|value| serde_json::from_str(&value)).transpose()?.unwrap_or_default())
    }
    pub fn set_quit_preference(&self, choice: QuitPreference) -> Result<()> {
        self.0.execute(
            "INSERT INTO app_setting(key,value) VALUES('quit_preference',?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value", [serde_json::to_string(&choice)?],
        )?;
        Ok(())
    }
    pub fn default_profile(&self) -> Result<DefaultProfile> {
        let saved: Option<String> = self.0.query_row(
            "SELECT value FROM app_setting WHERE key='default_profile'", [], |row| row.get(0),
        ).optional()?;
        Ok(saved.map(|value| serde_json::from_str(&value)).transpose()?.unwrap_or_default())
    }
    pub fn set_default_profile(&self, profile: &DefaultProfile) -> Result<()> {
        self.0.execute(
            "INSERT INTO app_setting(key,value) VALUES('default_profile',?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value", [serde_json::to_string(profile)?],
        )?;
        Ok(())
    }
    pub fn schema_version(&self) -> Result<u32> {
        Ok(self.0.query_row("PRAGMA user_version", [], |row| row.get(0))?)
    }
    pub fn domain_port(&self) -> Result<Option<NonZeroU16>> {
        let saved: Option<String> = self
            .0
            .query_row(
                "SELECT value FROM app_setting WHERE key='domain_port'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        saved
            .map(|value| value.parse().map_err(Into::into))
            .transpose()
    }
    /// What a start that succeeded leaves for the next one: the port it bound, how the site is
    /// published and the language its console was given. They are written together or not at
    /// all, so a start that fails changes nothing the next start reads.
    pub fn set_started(
        &self,
        port: NonZeroU16,
        publication: &super::hosted::Publication,
        console_language: Option<&str>,
    ) -> Result<()> {
        let write = Transaction::new_unchecked(&self.0, TransactionBehavior::Immediate)?;
        {
            let mut set = write.prepare(
                "INSERT INTO app_setting(key,value) VALUES(?1,?2)
                 ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            )?;
            set.execute(("domain_port", port.to_string()))?;
            set.execute(("publication", serde_json::to_string(publication)?))?;
            if let Some(language) = console_language {
                set.execute(("console_language", language))?;
            }
        }
        write.commit()?;
        Ok(())
    }
    pub fn open(directory: &Path) -> Result<Self> {
        std::fs::create_dir_all(directory)?;
        // Resolve the directory so SQLite can create journals beside long Windows paths.
        let mut db = sqlite_store::open_canonical(&directory.join("app.sqlite"), OpenFlags::default())
            .map_err(anyhow::Error::from_boxed)?;
        db.busy_timeout(sqlite_store::BUSY_TIMEOUT)?;
        let version: u32 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        match version {
            FORMAT_VERSION => {
                sqlite_store::enable_wal_full(&db, false)?;
            }
            0 => {
                let tables: u32 = db.query_row(
                    "SELECT count(*) FROM sqlite_master WHERE type='table'",
                    [],
                    |row| row.get(0),
                )?;
                if tables != 0 {
                    bail!(
                        "unsupported_storage_version: app.sqlite uses the private version 0 format. \
                         Keep this profile for the App build that created it, or start with a separate PIIK_APP_DATA_DIR."
                    );
                }
                sqlite_store::enable_wal_full(&db, false)?;
                let write = db.transaction_with_behavior(TransactionBehavior::Immediate)?;
                write.execute_batch(&format!(
                    "CREATE TABLE app_site (
                       origin TEXT PRIMARY KEY, data_id TEXT NOT NULL, allowed INTEGER NOT NULL);
                     CREATE TABLE app_setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                     CREATE TABLE app_bookmark (
                       id TEXT PRIMARY KEY, origin TEXT NOT NULL UNIQUE, name TEXT NOT NULL);
                     PRAGMA user_version = {FORMAT_VERSION};"
                ))?;
                write.execute(
                    "INSERT INTO app_bookmark(id,origin,name) VALUES(?1,?2,?3)",
                    params![Uuid::new_v4().to_string(), "https://demo.piik.tv", "Piik Demo"],
                )?;
                write.commit()?;
            }
            _ => bail!("unsupported_storage_version"),
        }
        Ok(Self(db))
    }
    pub fn bookmarks(&self) -> Result<Vec<Bookmark>> {
        let mut statement = self
            .0
            .prepare("SELECT id, origin, name FROM app_bookmark ORDER BY rowid")?;
        let rows = statement.query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get(1)?, row.get(2)?))
        })?;
        rows.map(|row| {
            let (id, origin, name) = row?;
            Ok(Bookmark {
                id: Uuid::parse_str(&id)?,
                origin,
                name,
            })
        })
        .collect()
    }
    pub fn redirects_enabled(&self) -> Result<bool> {
        self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM app_setting WHERE key='https_redirects' AND value='1')",
            [], |row| row.get(0),
        ).map_err(Into::into)
    }
    pub fn set_redirects_enabled(&self, enabled: bool) -> Result<()> {
        self.0.execute(
            "INSERT INTO app_setting(key,value) VALUES('https_redirects',?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value", [enabled],
        )?;
        Ok(())
    }
    // Redirect rules belong to the launcher, never to the App access list.
    // Keep one exact destination hostname per entry, without its temporary port.
    pub fn redirect_host(&self, entry: &str) -> Result<Option<String>> {
        Ok(self.0.query_row(
            "SELECT value FROM app_setting WHERE key=?1", [format!("redirect:{entry}")],
            |row| row.get(0),
        ).optional()?)
    }
    pub fn remember_redirect(&self, entry: &str, host: &str) -> Result<()> {
        self.0.execute(
            "INSERT INTO app_setting(key,value) VALUES(?1,?2)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![format!("redirect:{entry}"), host],
        )?;
        Ok(())
    }
    pub fn redirect_hosts(&self) -> Result<BTreeMap<String, String>> {
        let mut query = self.0.prepare(
            "SELECT substr(key, length('redirect:') + 1), value FROM app_setting WHERE key GLOB 'redirect:*'",
        )?;
        let rows = query.query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?;
        Ok(rows.collect::<rusqlite::Result<_>>()?)
    }
    pub fn forget_redirect(&self, entry: &str, host: &str) -> Result<()> {
        self.0.execute("DELETE FROM app_setting WHERE key=?1 AND value=?2", params![format!("redirect:{entry}"), host])?;
        Ok(())
    }
    pub fn save_entry(&self, bookmark: &Bookmark, host: Option<&str>) -> Result<bool> {
        let tx = self.0.unchecked_transaction()?;
        self.0.execute(
            "DELETE FROM app_setting WHERE key IN
             (SELECT 'redirect:' || origin FROM app_bookmark WHERE id=?1 AND origin<>?2)",
            params![bookmark.id.to_string(), bookmark.origin],
        )?;
        if !self.save_bookmark(bookmark)? { return Ok(false); }
        if let Some(host) = host {
            self.remember_redirect(&bookmark.origin, host)?;
        }
        tx.commit()?;
        Ok(true)
    }
    // False means another bookmark already owns this origin.
    pub fn save_bookmark(&self, bookmark: &Bookmark) -> Result<bool> {
        let duplicate: bool = self.0.query_row(
            "SELECT EXISTS(SELECT 1 FROM app_bookmark WHERE origin=?1 AND id<>?2)",
            params![bookmark.origin, bookmark.id.to_string()],
            |row| row.get(0),
        )?;
        if duplicate {
            return Ok(false);
        }
        self.0.execute(
            "INSERT INTO app_bookmark(id,origin,name) VALUES(?1,?2,?3)
             ON CONFLICT(id) DO UPDATE SET origin=excluded.origin,name=excluded.name",
            params![bookmark.id.to_string(), bookmark.origin, bookmark.name],
        )?;
        Ok(true)
    }
    pub fn delete_bookmark(&self, id: Uuid) -> Result<()> {
        let tx = self.0.unchecked_transaction()?;
        self.0.execute(
            "DELETE FROM app_setting WHERE key IN (SELECT 'redirect:' || origin FROM app_bookmark WHERE id=?1)",
            [id.to_string()],
        )?;
        self.0
            .execute("DELETE FROM app_bookmark WHERE id=?1", [id.to_string()])?;
        tx.commit()?;
        Ok(())
    }
    pub fn approved(&self) -> Result<BTreeMap<String, Uuid>> {
        let mut statement = self
            .0
            .prepare("SELECT origin, data_id FROM app_site WHERE allowed = ?1")?;
        let rows = statement.query_map([APPROVAL_SCOPE], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?;
        rows.map(|row| {
            let (site, id) = row?;
            Ok((origin(&site)?, Uuid::parse_str(&id)?))
        })
        .collect()
    }
    pub fn startup(&self) -> Result<StartupIntent> {
        let saved: Option<String> = self
            .0
            .query_row(
                "SELECT value FROM app_setting WHERE key = 'startup'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        // An unreadable preference should still let the launcher open.
        Ok(saved
            .and_then(|value| serde_json::from_str(&value).ok())
            .unwrap_or_default())
    }
    /// How this device's own site is published, as it last started. The form that starts the
    /// site opens from this record and a start with the App reads it; nothing else keeps a copy.
    /// Only an actual start may retain a new address. Editing a different mode keeps
    /// the saved fields, never a server the launcher merely suggested.
    pub fn saved_publication(&self) -> Result<Option<super::hosted::Publication>> {
        let saved: Option<String> = self
            .0
            .query_row(
                "SELECT value FROM app_setting WHERE key = 'publication'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        // An unreadable record leaves the form as on a first run. The launcher still opens.
        Ok(saved.and_then(|value| serde_json::from_str(&value).ok()))
    }
    pub fn publication(&self) -> Result<Option<super::hosted::Publication>> {
        Ok(self.saved_publication()?.map(super::hosted::Publication::resolved))
    }
    /// The language the console of the App last spoke, so that a start with nobody at the
    /// launcher speaks it again. It is the App's presentation and belongs to no site.
    pub fn console_language(&self) -> Result<Option<String>> {
        Ok(self
            .0
            .query_row(
                "SELECT value FROM app_setting WHERE key = 'console_language'",
                [],
                |row| row.get(0),
            )
            .optional()?)
    }
    pub fn local_namespace(&self) -> Result<Uuid> {
        let saved: Option<String> = self
            .0
            .query_row(
                "SELECT value FROM app_setting WHERE key = 'domain'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        if let Some(saved) = saved {
            return Ok(serde_json::from_str::<LocalNamespace>(&saved)?.namespace);
        }
        let local = LocalNamespace {
            namespace: Uuid::new_v4(),
        };
        self.0.execute(
            "INSERT INTO app_setting(key,value) VALUES('domain',?1)",
            [serde_json::to_string(&local)?],
        )?;
        Ok(local.namespace)
    }
    pub fn set_startup(&self, startup: &StartupIntent) -> Result<()> {
        if let StartupIntent::External(site) = startup {
            if !self.approved()?.contains_key(site) {
                bail!("site_not_approved");
            }
        }
        self.0.execute(
            "INSERT INTO app_setting(key,value) VALUES('startup',?1)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            [serde_json::to_string(startup)?],
        )?;
        Ok(())
    }
    pub fn approve(
        &mut self,
        site: &str,
        allowed: bool,
        current_invitation: bool,
    ) -> Result<Uuid> {
        let clear_startup = !allowed
            && match self.startup()? {
                StartupIntent::External(origin) => origin == site,
                StartupIntent::Owned => current_invitation,
                StartupIntent::None => false,
            };
        let transaction = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let previous: Option<String> = transaction
            .query_row(
                "SELECT data_id FROM app_site WHERE origin = ?1",
                [site],
                |row| row.get(0),
            )
            .optional()?;
        let id = match previous {
            Some(id) => Uuid::parse_str(&id)?,
            None => Uuid::new_v4(),
        };
        transaction.execute(
            "INSERT INTO app_site(origin,data_id,allowed) VALUES(?1,?2,?3)
             ON CONFLICT(origin) DO UPDATE SET allowed=excluded.allowed",
            params![
                site,
                id.to_string(),
                if allowed { APPROVAL_SCOPE } else { 0 }
            ],
        )?;
        if clear_startup {
            transaction.execute("DELETE FROM app_setting WHERE key='startup'", [])?;
        }
        transaction.commit()?;
        Ok(id)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn v1_registration_and_pending_retirement_reopen_by_server() -> Result<()> {
        use super::super::{hosted::Mode, tunnel::Registration};
        let directory = tempfile::tempdir()?;
        let previous = "https://previous.example:8787";
        let current = "https://current.example";
        // Read the stored format directly so changing the writer cannot mask lost records.
        let sites = Sites::open(directory.path())?;
        let retiring = serde_json::json!({"Owned": {
            "channel": Uuid::new_v4(),
            "key": crate::tunnel_protocol::generate_channel_key()?,
            "origin": "https://abcdefghijklmnop.previous.example:8787",
            "retiring": true
        }});
        sites.0.execute(
            "INSERT INTO app_setting(key,value) VALUES
                ('publication',?1), ('relay:https://current.example',?2),
                ('relay:https://previous.example:8787',?3)",
            params![
                serde_json::json!({"mode":"relay","relayServer":current}).to_string(),
                r#""Paused""#,
                retiring.to_string(),
            ],
        )?;
        drop(sites);

        let sites = Sites::open(directory.path())?;
        let saved = sites.publication()?.unwrap();
        assert!(matches!(saved.mode, Mode::Tunnel));
        assert_eq!(saved.tunnel_server.as_deref(), Some(current));
        assert_eq!(serde_json::to_value(&saved)?, serde_json::json!({"mode":"tunnel","tunnelServer":current}));
        assert!(matches!(sites.tunnel(current)?, Some(Registration::Paused)));
        let pending = sites.pending_retirements()?;
        assert_eq!(pending.len(), 1);
        assert_eq!(pending[0].0, previous);
        assert!(serde_json::to_value(&pending[0].1)? == retiring);
        Ok(())
    }

    #[test]
    fn tunnel_cooldown_reopens_only_in_its_own_profile() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let other = tempfile::tempdir()?;
        let delay = Duration::from_secs(86_400);
        let retry_at = Instant::now() + delay;
        let manual_at = retry_at - Duration::from_secs(120);
        Sites::open(directory.path())?.set_tunnel_cooldown(Some(Cooldown { attempt: 4, retry_at, manual_at }))?;
        assert!(Sites::open(other.path())?.tunnel_cooldown()?.is_none());
        let reopened = Sites::open(directory.path())?;
        let restored = reopened.tunnel_cooldown()?.unwrap();
        assert_eq!(restored.attempt, 4);
        assert_eq!(restored.retry_at - restored.manual_at, Duration::from_secs(120));
        assert!(restored.retry_at > Instant::now() + Duration::from_secs(3_600));
        assert!(restored.retry_at <= Instant::now() + delay);
        assert_eq!(reopened.schema_version()?, FORMAT_VERSION);
        reopened.0.execute("UPDATE app_setting SET value='{' WHERE key='tunnel_cooldown'", [])?;
        assert!(reopened.tunnel_cooldown().is_err());
        reopened.set_tunnel_cooldown(None)?;
        assert!(reopened.tunnel_cooldown()?.is_none());
        Ok(())
    }

    #[test]
    fn tunnel_cooldown_counts_downtime_without_extending_a_rewound_clock() {
        let now = Instant::now();
        let saved = SystemTime::now();
        let remaining = Duration::from_secs(90);
        let restore = |wall| SavedCooldown { attempt: 2, saved, remaining, manual_remaining: None }.restore(wall, now);
        assert_eq!(restore(saved).unwrap().manual_at, now + remaining);
        assert_eq!(restore(saved - remaining).unwrap().retry_at, now + remaining);
        assert_eq!(restore(saved + Duration::from_secs(30)).unwrap().retry_at, now + Duration::from_secs(60));
        assert!(restore(saved + remaining).is_none());
    }

    #[test]
    fn legacy_automatic_publication_resolves_on_read_and_keeps_explicit_providers() -> Result<()> {
        use super::super::hosted::Publication;
        use serde_json::json;
        let directory = tempfile::tempdir()?;
        let sites = Sites::open(directory.path())?;
        let port = NonZeroU16::new(8791).unwrap();
        let raw = || sites.0.query_row("SELECT value FROM app_setting WHERE key='publication'", [], |row| row.get::<_, String>(0));
        for (stored, mode, server) in [
            (json!({"mode":"link"}), "tunnel", Some("https://piik.cc")),
            (json!({"mode":"link","lanAddress":"192.0.2.7","publicOrigin":"https://previous.example"}), "tunnel", Some("https://piik.cc")),
            (json!({"mode":"link","tunnelServer":"https://custom.example"}), "link", None),
            (json!({"mode":"link","linkProvider":"cloudflare"}), "link", None),
            (json!({"mode":"tunnel","tunnelServer":"https://custom.example"}), "tunnel", Some("https://custom.example")),
            (json!({"mode":"local","lanAddress":"192.0.2.7"}), "local", None),
            (json!({"mode":"external","publicOrigin":"https://site.example"}), "external", None),
        ] {
            sites.0.execute("INSERT OR REPLACE INTO app_setting(key,value) VALUES('publication',?1)", [stored.to_string()])?;
            let saved = sites.publication()?.unwrap();
            let request = saved.request(None);
            request.validate()?;
            let form = serde_json::to_value(&saved)?;
            let start = serde_json::to_value(&request)?;
            assert_eq!(form["mode"], mode, "{stored}");
            assert_eq!(start["mode"], mode, "{stored}");
            assert_eq!(start["tunnelServer"].as_str(), server, "{stored}");
            for key in ["lanAddress", "publicOrigin", "tunnelServer"] {
                if stored.get(key).is_some() { assert_eq!(form[key], stored[key]); }
            }
            assert_eq!(raw()?, stored.to_string());
            sites.set_started(port, &Publication::started(sites.saved_publication()?, &request), None)?;
            let written: serde_json::Value = serde_json::from_str(&raw()?)?;
            assert_eq!(written["mode"], mode);
            if mode == "link" { assert_eq!(written["linkProvider"], "cloudflare"); }
            assert_eq!(serde_json::to_value(sites.publication()?.unwrap().request(None))?, start);
        }
        for choice in [json!({"mode":"external","publicOrigin":"https://my.example"}), json!({"mode":"local"})] {
            sites.0.execute("UPDATE app_setting SET value=?1 WHERE key='publication'", [json!({"mode":"link"}).to_string()])?;
            assert!(sites.publication()?.unwrap().tunnel_server.is_some());
            let switched = Publication::started(sites.saved_publication()?, &serde_json::from_value(choice.clone())?);
            sites.set_started(port, &switched, None)?;
            assert_eq!(serde_json::from_str::<serde_json::Value>(&raw()?)?, choice);
        }
        let explicit = Publication::started(None, &serde_json::from_value(json!({"mode":"link"}))?);
        sites.set_started(port, &explicit, None)?;
        sites.set_startup(&StartupIntent::Owned)?;
        drop(sites);
        let sites = Sites::open(directory.path())?;
        assert!(matches!(sites.startup()?, StartupIntent::Owned));
        let saved = sites.publication()?.unwrap();
        assert_eq!(serde_json::to_value(&saved)?, json!({"mode":"link","linkProvider":"cloudflare"}));
        assert_eq!(serde_json::to_value(saved.request(None))?["mode"], "link");
        Ok(())
    }

    #[test]
    fn a_site_s_publication_is_one_record_and_the_startup_preference_carries_no_copy() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let record: super::super::hosted::Publication = serde_json::from_value(
            serde_json::json!({"mode":"external", "publicOrigin":"https://piik.example"}),
        )?;
        {
            let sites = Sites::open(directory.path())?;
            assert!(sites.publication()?.is_none());
            sites.set_started(NonZeroU16::new(8791).unwrap(), &record, Some("zh"))?;
            let other = serde_json::from_value(serde_json::json!({"mode":"link","linkProvider":"cloudflare"}))?;
            sites.0.execute_batch("CREATE TEMP TRIGGER reject_language BEFORE INSERT ON app_setting
                WHEN NEW.key='console_language' BEGIN SELECT RAISE(ABORT,'language refused'); END;")?;
            let failed = sites.set_started(NonZeroU16::new(9000).unwrap(), &other, Some("en")).unwrap_err();
            assert!(failed.to_string().contains("language refused"));
            assert_eq!(sites.domain_port()?.unwrap().get(), 8791);
            assert_eq!(sites.console_language()?.as_deref(), Some("zh"));
            assert_eq!(serde_json::to_value(sites.publication()?.unwrap())?, serde_json::to_value(&record)?);
            sites.0.execute_batch("DROP TRIGGER reject_language")?;
            sites.set_started(NonZeroU16::new(9000).unwrap(), &other, Some("en"))?;
            drop(sites);
            let sites = Sites::open(directory.path())?;
            assert_eq!(sites.domain_port()?.unwrap().get(), 9000);
            assert_eq!(sites.console_language()?.as_deref(), Some("en"));
            assert_eq!(serde_json::to_value(sites.publication()?.unwrap())?, serde_json::to_value(&other)?);
            sites.set_started(NonZeroU16::new(8791).unwrap(), &record, Some("zh"))?;
            // A later start that names no language leaves the console's as it was.
            sites.set_started(NonZeroU16::new(8792).unwrap(), &record, None)?;
            sites.set_startup(&StartupIntent::Owned)?;
        }
        // The record outlives the App, with the preference on or off.
        let sites = Sites::open(directory.path())?;
        assert!(matches!(sites.startup()?, StartupIntent::Owned));
        let stored: String = sites.0.query_row("SELECT value FROM app_setting WHERE key='startup'", [], |row| row.get(0))?;
        assert_eq!(stored, r#"{"kind":"owned"}"#);
        sites.set_startup(&StartupIntent::None)?;
        assert_eq!(sites.console_language()?.as_deref(), Some("zh"));
        assert_eq!(sites.domain_port()?.unwrap().get(), 8792);
        assert_eq!(
            serde_json::to_value(sites.publication()?.unwrap())?,
            serde_json::json!({"mode":"external", "publicOrigin":"https://piik.example"})
        );
        // A preference stored before the record existed carried its own request. It reads as off.
        sites.0.execute(
            "UPDATE app_setting SET value=?1 WHERE key='startup'",
            [r#"{"kind":"owned","value":{"mode":"link"}}"#],
        )?;
        assert!(matches!(sites.startup()?, StartupIntent::None));
        // An unreadable record is a first run, not a launcher that cannot open.
        sites.0.execute("UPDATE app_setting SET value='{' WHERE key='publication'", [])?;
        assert!(sites.publication()?.is_none());
        Ok(())
    }

    #[test]
    fn fresh_app_format_writes_current_version_and_rejects_unversioned_tables() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let sites = Sites::open(directory.path())?;
        assert_eq!(sites.schema_version()?, FORMAT_VERSION);
        assert_eq!(FORMAT_VERSION, 1);
        drop(sites);
        let reopened = Sites::open(directory.path())?;
        assert_eq!(reopened.schema_version()?, FORMAT_VERSION);
        drop(reopened);

        let stale = tempfile::tempdir()?;
        let path = stale.path().join("app.sqlite");
        let db = Connection::open(&path)?;
        db.execute_batch("CREATE TABLE app_setting (key TEXT PRIMARY KEY, value TEXT NOT NULL);")?;
        drop(db);
        let before = std::fs::read(&path)?;
        let error = Sites::open(stale.path())
            .err()
            .expect("unversioned populated database opened")
            .to_string();
        assert!(error.starts_with(
            "unsupported_storage_version: app.sqlite uses the private version 0 format"
        ));
        assert!(error.contains("PIIK_APP_DATA_DIR"));
        assert_eq!(std::fs::read(&path)?, before);
        Ok(())
    }

    #[test]
    fn newer_app_format_is_rejected_without_changing_data_or_schema() -> Result<()> {
        let future_version = FORMAT_VERSION + 1;
        for populated in [false, true] {
            let directory = tempfile::tempdir()?;
            let path = directory.path().join("app.sqlite");
            if populated {
                let mut sites = Sites::open(directory.path())?;
                assert_eq!(sites.schema_version()?, FORMAT_VERSION);
                let site = "https://approved.example";
                sites.approve(site, true, false)?;
                sites.local_namespace()?;
                sites.set_started(NonZeroU16::new(12345).unwrap(), &serde_json::from_value(serde_json::json!({"mode":"link"}))?, None)?;
                sites.set_startup(&StartupIntent::External(site.into()))?;
                sites.save_bookmark(&Bookmark {
                    id: Uuid::new_v4(),
                    origin: "https://bookmark.example".into(),
                    name: "Friend".into(),
                })?;
            }
            let db = Connection::open(&path)?;
            db.execute_batch(&format!(
                "CREATE TABLE future_setting (value TEXT NOT NULL);
                INSERT INTO future_setting VALUES('retained'); PRAGMA user_version={future_version};"
            ))?;
            drop(db);
            let before = std::fs::read(&path)?;
            assert_eq!(
                Sites::open(directory.path())
                    .err()
                    .expect("newer format opened")
                    .to_string(),
                "unsupported_storage_version"
            );
            assert_eq!(std::fs::read(&path)?, before);
            let db = Connection::open(&path)?;
            let version: u32 = db.query_row("PRAGMA user_version", [], |row| row.get(0))?;
            let tables: u32 = db.query_row(
                "SELECT count(*) FROM sqlite_master WHERE type='table'
                AND name IN ('app_site','app_setting','app_bookmark')",
                [],
                |row| row.get(0),
            )?;
            let value: String =
                db.query_row("SELECT value FROM future_setting", [], |row| row.get(0))?;
            assert_eq!(version, future_version);
            assert_eq!(tables, if populated { 3 } else { 0 });
            assert_eq!(value, "retained");
        }
        Ok(())
    }

    #[test]
    fn local_namespace_retains_existing_data_without_storing_an_owner_key() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let sites = Sites::open(directory.path())?;
        let namespace = sites.local_namespace()?;
        let saved: String = sites.0.query_row(
            "SELECT value FROM app_setting WHERE key='domain'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&saved)?,
            serde_json::json!({"namespace": namespace}),
        );
        let existing = serde_json::json!({
            "owner": "unused-bootstrap-seed",
            "namespace": namespace,
        }).to_string();
        sites.0.execute(
            "UPDATE app_setting SET value=?1 WHERE key='domain'",
            [&existing],
        )?;
        drop(sites);
        let sites = Sites::open(directory.path())?;
        assert_eq!(sites.local_namespace()?, namespace);
        let retained: String = sites.0.query_row(
            "SELECT value FROM app_setting WHERE key='domain'",
            [],
            |row| row.get(0),
        )?;
        assert_eq!(retained, existing);
        Ok(())
    }

    #[test]
    fn demo_is_an_ordinary_bookmark_only_on_first_open() -> Result<()> {
        let directory = tempfile::tempdir()?;
        {
            let sites = Sites::open(directory.path())?;
            let mut bookmarks = sites.bookmarks()?;
            assert_eq!(bookmarks.len(), 1);
            let demo = bookmarks.first_mut().unwrap();
            assert_eq!(demo.origin, "https://demo.piik.tv");
            assert!(sites.approved()?.is_empty());
            assert!(matches!(sites.startup()?, StartupIntent::None));
            demo.name = "Friends".into();
            assert!(sites.save_bookmark(demo)?);
            assert!(sites.bookmarks()?[0] == *demo);
            sites.delete_bookmark(demo.id)?;
        }
        assert!(Sites::open(directory.path())?.bookmarks()?.is_empty());
        Ok(())
    }

    #[test]
    fn bookmarks_reopen_edit_and_delete_without_changing_approval_or_startup() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let site = "https://friend.example";
        let mut bookmark = Bookmark {
            id: Uuid::new_v4(),
            origin: site.into(),
            name: "Friend".into(),
        };
        let namespace = {
            let mut sites = Sites::open(directory.path())?;
            sites.delete_bookmark(sites.bookmarks()?[0].id)?;
            assert!(sites.save_bookmark(&bookmark)?);
            assert!(sites.approved()?.is_empty());
            assert!(matches!(sites.startup()?, StartupIntent::None));
            let namespace = sites.approve(site, true, false)?;
            sites.set_startup(&StartupIntent::External(site.into()))?;
            namespace
        };
        let sites = Sites::open(directory.path())?;
        assert_eq!(sites.bookmarks()?[0].id, bookmark.id);
        bookmark.origin = "https://next.example".into();
        bookmark.name = String::new();
        assert!(sites.save_bookmark(&bookmark)?);
        assert_eq!(sites.bookmarks()?[0].origin, bookmark.origin);
        assert!(sites.bookmarks()?[0].name.is_empty());
        let duplicate = Bookmark {
            id: Uuid::new_v4(),
            origin: bookmark.origin.clone(),
            name: "Other".into(),
        };
        assert!(!sites.save_bookmark(&duplicate)?);
        sites.delete_bookmark(bookmark.id)?;
        assert!(sites.bookmarks()?.is_empty());
        assert_eq!(sites.approved()?.get(site), Some(&namespace));
        assert!(matches!(sites.startup()?, StartupIntent::External(origin) if origin == site));
        Ok(())
    }

    #[test]
    fn capture_requires_current_consent_and_preserves_room_namespace() -> Result<()> {
        let directory = std::env::temp_dir().join(format!("piik-site-consent-{}", Uuid::new_v4()));
        let mut sites = Sites::open(&directory)?;
        let site = "https://channel.example";
        let namespace = sites.approve(site, true, false)?;
        sites
            .0
            .execute("UPDATE app_site SET allowed=1 WHERE origin=?1", [site])?;
        assert!(!sites.approved()?.contains_key(site));
        assert!(sites
            .set_startup(&StartupIntent::External(site.into()))
            .is_err());
        assert_eq!(sites.approve(site, true, false)?, namespace);
        assert_eq!(sites.approved()?.get(site), Some(&namespace));
        sites.set_startup(&StartupIntent::External(site.into()))?;
        sites.approve(site, false, false)?;
        assert!(sites.approved()?.is_empty());
        assert!(matches!(sites.startup()?, StartupIntent::None));
        assert_eq!(sites.approve(site, true, false)?, namespace);
        drop(sites);
        std::fs::remove_dir_all(directory)?;
        Ok(())
    }

    #[test]
    fn unreadable_startup_preference_allows_reselection() -> Result<()> {
        let directory = tempfile::tempdir()?;
        let mut sites = Sites::open(directory.path())?;
        let site = "https://channel.example";
        for saved in ["", site, "{", r#"{"kind":"external"}"#] {
            sites.0.execute(
                "INSERT OR REPLACE INTO app_setting(key,value) VALUES('startup',?1)",
                [saved],
            )?;
            assert!(matches!(sites.startup()?, StartupIntent::None));
        }
        sites.approve(site, true, false)?;
        sites.set_startup(&StartupIntent::External(site.into()))?;
        assert!(matches!(sites.startup()?, StartupIntent::External(origin) if origin == site));
        sites.set_startup(&StartupIntent::None)?;
        let sites = Sites::open(directory.path())?;
        assert!(matches!(sites.startup()?, StartupIntent::None));
        Ok(())
    }

    #[test]
    fn long_data_directory_retains_approval_and_namespace_after_reopen() -> Result<()> {
        let root = tempfile::tempdir()?;
        let directory = root
            .path()
            .join("app-data-".repeat(16))
            .join("room-data-".repeat(16));
        let site = "https://channel.example";
        let (namespace, local_namespace) = {
            let mut sites = Sites::open(&directory)?;
            let namespace = sites.approve(site, true, false)?;
            sites.set_startup(&StartupIntent::External(site.into()))?;
            let saved: String = sites.0.query_row(
                "SELECT value FROM app_setting WHERE key='startup'",
                [],
                |row| row.get(0),
            )?;
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&saved)?,
                serde_json::json!({"kind": "external", "value": site})
            );
            assert!(sites.domain_port()?.is_none());
            sites.set_started(NonZeroU16::new(31337).unwrap(), &serde_json::from_value(serde_json::json!({"mode":"link"}))?, None)?;
            (namespace, sites.local_namespace()?)
        };
        let sites = Sites::open(&directory)?;
        assert_eq!(sites.approved()?.get(site), Some(&namespace));
        assert!(matches!(sites.startup()?, StartupIntent::External(origin) if origin == site));
        assert_eq!(sites.domain_port()?.unwrap().get(), 31337);
        assert_eq!(sites.local_namespace()?, local_namespace);
        Ok(())
    }

    #[test]
    fn sites_open_uses_wal_full_and_preserves_future_version_bytes() -> Result<()> {
        let future_dir = tempfile::tempdir()?;
        let db_path = future_dir.path().join("app.sqlite");
        {
            let db = Connection::open(&db_path)?;
            db.execute_batch("CREATE TABLE future_data(x INTEGER); PRAGMA user_version = 99;")?;
        }
        let before = std::fs::read(&db_path)?;
        assert!(Sites::open(future_dir.path()).is_err());
        assert_eq!(
            std::fs::read(&db_path)?,
            before,
            "unknown future app.sqlite must remain byte-for-byte untouched without WAL mutation"
        );
        assert!(!future_dir.path().join("app.sqlite-wal").exists());

        let fresh_dir = tempfile::tempdir()?;
        let sites = Sites::open(fresh_dir.path())?;
        let journal: String = sites
            .0
            .pragma_query_value(None, "journal_mode", |row| row.get(0))?;
        let sync: i64 = sites
            .0
            .pragma_query_value(None, "synchronous", |row| row.get(0))?;
        assert_eq!(journal.to_ascii_lowercase(), "wal");
        assert_eq!(sync, 2, "app.sqlite must use synchronous=FULL (2)");
        Ok(())
    }
}
