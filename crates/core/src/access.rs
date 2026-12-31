use crate::wire::{identity_image, Permission, RoomAccess, RoomIcon};
use argon2::{
    password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Algorithm, Argon2, Params, Version,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use uuid::Uuid;

#[derive(Clone, Copy)]
pub enum RoomPermission {
    Read,
    Manage,
}

/// The room host retains its picture alongside the public decorative key.
#[derive(Clone, Default, Deserialize, Serialize)]
pub struct RoomAppearance {
    pub icon: RoomIcon,
    #[serde(
        default,
        deserialize_with = "crate::wire::avatar",
        skip_serializing_if = "Option::is_none"
    )]
    pub picture: Option<String>,
}

impl RoomAppearance {
    pub fn validate(&self) -> Result<(), &'static str> {
        if self
            .picture
            .as_deref()
            .is_some_and(|picture| !identity_image(picture))
        {
            return Err("invalid_identity_image");
        }
        Ok(())
    }
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoomState {
    pub id: String,
    pub name: String,
    #[serde(flatten)]
    pub appearance: RoomAppearance,
    pub creator_id: Uuid,
    pub access: RoomAccess,
    pub hidden: bool,
    pub voice_bitrate: u32,
    #[serde(deserialize_with = "Option::deserialize")]
    pub relay_capacity: Option<u32>,
    pub allow_service_relay: bool,
    #[serde(deserialize_with = "Option::deserialize")]
    password_hash: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    invite_key: Option<String>,
    pub grants: BTreeSet<Uuid>,
}

pub const DEFAULT_VOICE_BITRATE: u32 = 64_000;
/// Lower bound for room voice and screen audio.
pub const MIN_AUDIO_SEND_BITRATE: u32 = 6_000;
/// At 20 ms per frame this target leaves room for RTP/SRTP overhead in a 1200-byte packet.
pub const MAX_AUDIO_SEND_BITRATE: u32 = 320_000;
pub const DEFAULT_RELAY_CAPACITY: Option<u32> = None;
pub const PASSWORD_UTF16_LIMIT: usize = 128;
/// Minimum interval after an incorrect room password.
pub const ACCESS_RETRY_MS: u64 = 2_000;

pub fn supports_audio_send_bitrate(bitrate: u32) -> bool {
    (MIN_AUDIO_SEND_BITRATE..=MAX_AUDIO_SEND_BITRATE).contains(&bitrate)
}

pub fn digest(secret: &str) -> [u8; 32] {
    Sha256::digest(secret.as_bytes()).into()
}

pub(crate) fn hash_password(value: &str) -> Result<String, &'static str> {
    let salt = SaltString::encode_b64(Uuid::new_v4().as_bytes()).map_err(|_| "password_failed")?;
    Argon2::default()
        .hash_password(value.as_bytes(), &salt)
        .map(|hash| hash.to_string())
        .map_err(|_| "password_failed")
}

pub(crate) fn accepts_password(hash: &str, value: &str) -> bool {
    PasswordHash::new(hash).ok().is_some_and(|hash| {
        Argon2::default()
            .verify_password(value.as_bytes(), &hash)
            .is_ok()
    })
}

// PHC verification uses the stored work factors. Accept the profile we generate.
fn valid_password_hash(encoded: &str) -> bool {
    let Ok(hash) = PasswordHash::new(encoded) else {
        return false;
    };
    hash.algorithm == Algorithm::default().ident()
        && hash.version == Some(Version::default().into())
        && hash.salt.is_some()
        && hash.hash.is_some()
        && Params::try_from(&hash).is_ok_and(|params| {
            params.m_cost() == Params::DEFAULT_M_COST
                && params.t_cost() == Params::DEFAULT_T_COST
                && params.p_cost() == Params::DEFAULT_P_COST
        })
}

impl RoomState {
    pub(crate) fn validate_media_settings(&self) -> Result<(), &'static str> {
        if !supports_audio_send_bitrate(self.voice_bitrate) {
            return Err("invalid_audio_bitrate");
        }
        if self.relay_capacity == Some(0) {
            return Err("invalid_relay_capacity");
        }
        Ok(())
    }

    /// Validate retained policy without changing its password or invitation.
    pub fn validate(&self) -> Result<(), &'static str> {
        self.appearance.validate()?;
        if !crate::wire::valid_id(&self.id)
            || self.validate_media_settings().is_err()
            || self.creator_id.is_nil()
            || crate::wire::title(&self.name).as_deref() != Some(self.name.as_str())
            || self.grants.iter().any(Uuid::is_nil)
            || (self.access == RoomAccess::Public && (self.hidden || self.password_hash.is_some()))
            || self
                .password_hash
                .as_ref()
                .is_some_and(|hash| !valid_password_hash(hash))
            || self
                .invite_key
                .as_ref()
                .is_some_and(|key| !crate::wire::valid_id(key))
        {
            return Err("invalid_room_policy");
        }
        Ok(())
    }

    pub fn new(
        id: String,
        name: String,
        icon: RoomIcon,
        creator_id: Uuid,
        access: RoomAccess,
        hidden: bool,
        password: Option<String>,
    ) -> Result<Self, &'static str> {
        let mut room = Self {
            id,
            name: String::new(),
            appearance: RoomAppearance::default(),
            creator_id,
            access,
            hidden,
            voice_bitrate: DEFAULT_VOICE_BITRATE,
            relay_capacity: DEFAULT_RELAY_CAPACITY,
            // A room uses the site's forwarding once offered; its manager may decline.
            allow_service_relay: true,
            password_hash: None,
            invite_key: None,
            grants: BTreeSet::new(),
        };
        room.update(
            name,
            RoomAppearance {
                icon,
                picture: None,
            },
            access,
            hidden,
            password.map(Some),
        )?;
        Ok(room)
    }

    pub fn manages(&self, user: Uuid) -> bool {
        user == self.creator_id
    }
    pub fn reads(&self, user: Uuid) -> bool {
        self.access == RoomAccess::Public || self.manages(user) || self.grants.contains(&user)
    }
    pub(crate) fn can_leave(&self, user: Uuid) -> bool {
        self.access == RoomAccess::Private && !self.manages(user) && self.grants.contains(&user)
    }
    /// The site names its owner with each input; the room keeps no copy.
    pub fn moderates(&self, user: Uuid, site_owner: Uuid) -> bool {
        self.reads(user) && (self.manages(user) || user == site_owner)
    }
    /// What the room's writer lets this person ask for, by the predicates its commands check.
    pub fn permissions(&self, user: Uuid, site_owner: Uuid) -> Vec<Permission> {
        Permission::held([
            (Permission::Read, self.reads(user)),
            (Permission::Manage, self.manages(user)),
            (Permission::Moderate, self.moderates(user, site_owner)),
            (Permission::Leave, self.can_leave(user)),
        ])
    }

    pub fn update(
        &mut self,
        name: String,
        appearance: RoomAppearance,
        access: RoomAccess,
        hidden: bool,
        password: Option<Option<String>>,
    ) -> Result<(), &'static str> {
        appearance.validate()?;
        let name = crate::wire::title(&name).ok_or("invalid_room_name")?;
        let hash = match password {
            Some(Some(value)) => {
                if access != RoomAccess::Private
                    || value.is_empty()
                    || value.encode_utf16().count() > PASSWORD_UTF16_LIMIT
                {
                    return Err("invalid_room_password");
                }
                Some(Some(hash_password(&value)?))
            }
            Some(None) => Some(None),
            None => None,
        };
        self.name = name;
        self.appearance = appearance;
        self.access = access;
        self.hidden = hidden && access == RoomAccess::Private;
        if let Some(hash) = hash {
            self.password_hash = hash;
        }
        if access == RoomAccess::Public {
            self.password_hash = None;
        }
        Ok(())
    }

    pub fn accepts_invite(&self, key: &str) -> bool {
        self.invite_key.as_deref().map(digest) == Some(digest(key))
    }

    pub(crate) fn invitation_digest(&self) -> Option<[u8; 32]> {
        if self.access != RoomAccess::Private {
            return None;
        }
        let key = self.invite_key.as_ref()?;
        Some(digest(&format!("piik-room-invitation-v1\0{}\0{key}", self.id)))
    }

    pub(crate) fn password_code_digest(&self) -> Option<[u8; 32]> {
        let hash = self.password_hash.as_ref()?;
        Some(digest(&format!("piik-room-password-v1\0{}\0{hash}", self.id)))
    }

    pub fn enter(
        &mut self,
        user: Uuid,
        password: Option<&str>,
        invite: Option<&str>,
        now: u64,
        retry_at: &mut BTreeMap<Uuid, u64>,
    ) -> Result<bool, &'static str> {
        if self.reads(user) {
            return Ok(false);
        }
        if !invite.is_some_and(|key| self.accepts_invite(key)) {
            let (Some(password), Some(hash)) = (password, &self.password_hash) else {
                return Err("room_access_required");
            };
            retry_at.retain(|_, deadline| *deadline > now);
            if retry_at.contains_key(&user) {
                return Err("rate_limited");
            }
            if !accepts_password(hash, password) {
                retry_at.insert(user, now.saturating_add(ACCESS_RETRY_MS));
                return Err("room_access_required");
            }
        }
        Ok(self.grants.insert(user))
    }

    pub fn invite(&mut self) -> String {
        let key = Uuid::new_v4().to_string();
        self.invite_key = Some(key.clone());
        key
    }

    pub fn invitation(&self) -> crate::wire::RoomInvitation {
        use crate::wire::RoomInvitation;
        match &self.invite_key {
            Some(key) => RoomInvitation::Available { key: key.clone() },
            None => RoomInvitation::Missing,
        }
    }

    pub(crate) fn has_password(&self) -> bool {
        self.password_hash.is_some()
    }

    /// Retain the existing room's access policy when restoring a backup over it.
    /// Content and non-authority settings come from `self`; admission stays with `current`.
    pub fn preserve_authority_from(&mut self, current: &Self) -> Result<(), &'static str> {
        if self.id != current.id || self.creator_id != current.creator_id {
            return Err("backup_room_mismatch");
        }
        self.validate()?;
        current.validate()?;
        self.access = current.access;
        self.hidden = current.hidden;
        self.grants = current.grants.clone();
        self.invite_key = current.invite_key.clone();
        self.password_hash = current.password_hash.clone();
        self.validate()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::wire::RoomAccess;

    fn private_room(
        id: &str,
        name: &str,
        creator: Uuid,
        hidden: bool,
        password: Option<&str>,
    ) -> RoomState {
        RoomState::new(
            id.into(),
            name.into(),
            RoomIcon::default(),
            creator,
            RoomAccess::Private,
            hidden,
            password.map(str::to_owned),
        )
        .unwrap()
    }

    #[test]
    fn restore_over_existing_room_preserves_current_authority_across_upgrade_and_rotations() {
        let creator = Uuid::new_v4();
        let alice = Uuid::new_v4();
        let bob = Uuid::new_v4();
        let mut retry_at = BTreeMap::new();

        // Snapshot A (e.g. exported on 3.1 before revocations/rotations): Alice granted, K1, P1.
        let mut backup_a = private_room("room-1", "Backup A", creator, false, Some("pass-1"));
        let k1 = backup_a.invite();
        assert_eq!(
            backup_a.enter(alice, None, Some(&k1), 1, &mut retry_at),
            Ok(true)
        );
        let backup_a_json = serde_json::to_string(&backup_a).unwrap();

        // Live room evolves: grant Bob, rotate to K2 / P2 -> snapshot B.
        let mut live = backup_a.clone();
        let k2 = live.invite();
        live.update(
            "Backup B".into(),
            RoomAppearance::default(),
            RoomAccess::Private,
            false,
            Some(Some("pass-2".into())),
        )
        .unwrap();
        assert_eq!(
            live.enter(bob, None, Some(&k2), 2, &mut retry_at),
            Ok(true)
        );
        let backup_b = live.clone();

        // Live room revokes Alice, hides room, rotates to K3 / P3.
        live.grants.remove(&alice);
        let k3 = live.invite();
        live.update(
            "Live Room".into(),
            RoomAppearance::default(),
            RoomAccess::Private,
            true,
            Some(Some("pass-3".into())),
        )
        .unwrap();
        live.voice_bitrate = 96_000;
        live.allow_service_relay = false;

        // 1. Restore 3.1-era backup A onto upgraded live room: content settings restore, authority stays live.
        let mut restored_a: RoomState = serde_json::from_str(&backup_a_json).unwrap();
        restored_a.preserve_authority_from(&live).unwrap();
        assert_eq!(restored_a.name, "Backup A");
        assert_eq!(restored_a.voice_bitrate, DEFAULT_VOICE_BITRATE);
        assert!(restored_a.allow_service_relay);
        assert!(matches!(restored_a.access, RoomAccess::Private));
        assert!(restored_a.hidden);
        assert!(!restored_a.reads(alice));
        assert!(restored_a.reads(bob));
        assert!(!restored_a.accepts_invite(&k1));
        assert!(!restored_a.accepts_invite(&k2));
        assert!(restored_a.accepts_invite(&k3));
        assert_eq!(
            restored_a.enter(alice, Some("pass-1"), None, 10, &mut retry_at),
            Err("room_access_required")
        );
        assert_eq!(
            restored_a.enter(alice, Some("pass-2"), None, 10_000, &mut retry_at),
            Err("room_access_required")
        );

        // 2. Multi-backup cross-restore A -> B -> remove password -> B: K2/P2 never revive.
        let mut restored_b = backup_b.clone();
        restored_b.preserve_authority_from(&restored_a).unwrap();
        assert_eq!(restored_b.name, "Backup B");
        assert!(!restored_b.reads(alice));
        assert!(restored_b.reads(bob));
        assert!(!restored_b.accepts_invite(&k2));
        assert!(restored_b.accepts_invite(&k3));
        assert_eq!(
            restored_b.enter(alice, Some("pass-2"), None, 20_000, &mut retry_at),
            Err("room_access_required")
        );

        let mut no_pw_live = restored_b.clone();
        no_pw_live
            .update(
                "Live No PW".into(),
                RoomAppearance::default(),
                RoomAccess::Private,
                true,
                Some(None),
            )
            .unwrap();
        assert!(!no_pw_live.has_password());
        let mut restored_after_pw_clear = backup_b;
        restored_after_pw_clear
            .preserve_authority_from(&no_pw_live)
            .unwrap();
        assert!(!restored_after_pw_clear.has_password());
        assert_eq!(
            restored_after_pw_clear.enter(alice, Some("pass-2"), None, 30_000, &mut retry_at),
            Err("room_access_required")
        );
        assert!(restored_after_pw_clear.accepts_invite(&k3));
    }

    #[test]
    fn restore_over_existing_room_keeps_access_and_hidden_in_both_directions() {
        let creator = Uuid::new_v4();
        let bob = Uuid::new_v4();

        // Public backup over Private hidden room keeps Private + hidden + credentials.
        let mut live_private = private_room("room-1", "Private Live", creator, true, Some("secret"));
        let key = live_private.invite();
        live_private.grants.insert(bob);
        let mut public_backup = RoomState::new(
            "room-1".into(),
            "Old Public".into(),
            RoomIcon::default(),
            creator,
            RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        public_backup.preserve_authority_from(&live_private).unwrap();
        assert_eq!(public_backup.name, "Old Public");
        assert!(matches!(public_backup.access, RoomAccess::Private));
        assert!(public_backup.hidden);
        assert!(public_backup.has_password());
        assert!(public_backup.accepts_invite(&key));
        assert!(public_backup.reads(bob));

        // Private backup over currently Public room stays Public (never locks out current room).
        let live_public = RoomState::new(
            "room-1".into(),
            "Now Public".into(),
            RoomIcon::default(),
            creator,
            RoomAccess::Public,
            false,
            None,
        )
        .unwrap();
        let mut private_backup =
            private_room("room-1", "Old Private", creator, true, Some("old-secret"));
        private_backup.invite();
        private_backup.preserve_authority_from(&live_public).unwrap();
        assert_eq!(private_backup.name, "Old Private");
        assert!(matches!(private_backup.access, RoomAccess::Public));
        assert!(!private_backup.hidden);
        assert!(!private_backup.has_password());
        assert!(private_backup.grants.is_empty());
        assert!(matches!(
            private_backup.invitation(),
            crate::wire::RoomInvitation::Missing
        ));
    }

    #[test]
    fn restore_rejects_mismatched_room_or_creator() {
        let creator = Uuid::new_v4();
        let other = Uuid::new_v4();
        let live = private_room("room-1", "Live", creator, false, None);

        let mut wrong_creator = private_room("room-1", "Foreign", other, false, None);
        assert_eq!(
            wrong_creator.preserve_authority_from(&live),
            Err("backup_room_mismatch")
        );

        let mut wrong_id = private_room("room-2", "Other", creator, false, None);
        assert_eq!(
            wrong_id.preserve_authority_from(&live),
            Err("backup_room_mismatch")
        );
    }
}
