// This file is required for Expo/React Native SQLite migrations - https://orm.drizzle.team/quick-sqlite/expo

import journal from './meta/_journal.json';
import m0000 from './0000_icy_stellaris.sql';
import m0001 from './0001_vengeful_vivisector.sql';
import m0002 from './0002_household_members.sql';
import m0003 from './0003_grey_james_howlett.sql';
import m0004 from './0004_safe_sleeper.sql';
import m0005 from './0005_pending_sync_dlq.sql';
import m0006 from './0006_round_betty_brant.sql';
import m0007 from './0007_household_members_updated_at.sql';
import m0008 from './0008_slip_scanning.sql';
import m0009 from './0009_soft_delete_tombstones.sql';
import m0010 from './0010_envelope_targets.sql';
import m0011 from './0011_oplog_foundations.sql';
import m0012 from './0012_derive_balances.sql';
import m0013 from './0013_emf_unique.sql';
import m0014 from './0014_drop_pending_sync.sql';
import m0015 from './0015_oplog_applied_and_tx_envelope_idx.sql';
import m0016 from './0016_envelope_contributions.sql';
import m0017 from './0017_transaction_hash.sql';
import m0018 from './0018_investments.sql';

export default {
  journal,
  migrations: {
    m0000,
    m0001,
    m0002,
    m0003,
    m0004,
    m0005,
    m0006,
    m0007,
    m0008,
    m0009,
    m0010,
    m0011,
    m0012,
    m0013,
    m0014,
    m0015,
    m0016,
    m0017,
    m0018,
  },
};
