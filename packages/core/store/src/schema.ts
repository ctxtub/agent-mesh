/** 任务库的表、索引和触发器都在这里登记，契约快照会比对。 */

/**
 * 库的结构版本。程序只打开新库和这个版本的库；改动已有结构时加一，并在部署时一次性改好现有的库。
 * 只新增表、索引或触发器时不用加，打开时会补上。
 */
export const USER_VERSION = 202

/** Store.audit/audits 可以读写的审计表。 */
export const AUDIT_TABLES: ReadonlySet<string> = new Set(['skill_audit', 'mcp_audit', 'settings_audit'])

/** 每次打开数据库时执行，已有的表、索引和触发器不动。 */
export const SCHEMA_SQL = `PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;
      PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS kv(bucket TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, PRIMARY KEY(bucket,key));
      CREATE INDEX IF NOT EXISTS kv_phase ON kv(bucket, json_extract(value,'$.phase'));
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY, agent TEXT NOT NULL, owner TEXT NOT NULL,
        context TEXT NOT NULL, binding TEXT NOT NULL, state TEXT NOT NULL, updated INTEGER NOT NULL, value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS task_scope ON tasks(agent,owner,updated DESC,id DESC);
      CREATE INDEX IF NOT EXISTS task_retention ON tasks(state,updated,id);
      CREATE INDEX IF NOT EXISTS task_binding ON tasks(binding);
      CREATE INDEX IF NOT EXISTS task_context ON tasks(context,agent);
      CREATE TABLE IF NOT EXISTS messages(agent TEXT NOT NULL,owner TEXT NOT NULL,id TEXT NOT NULL,hash TEXT NOT NULL,task TEXT NOT NULL,
        PRIMARY KEY(agent,owner,id));
      CREATE INDEX IF NOT EXISTS message_task ON messages(task);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY AUTOINCREMENT,task TEXT NOT NULL,value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS task_events ON events(task,seq);
      CREATE TABLE IF NOT EXISTS skill_audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,ref TEXT NOT NULL,
        op TEXT NOT NULL,value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS skill_audit_ref ON skill_audit(ref,seq);
      CREATE TABLE IF NOT EXISTS mcp_audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,ref TEXT NOT NULL,
        op TEXT NOT NULL,value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS mcp_audit_ref ON mcp_audit(ref,seq);
      CREATE TABLE IF NOT EXISTS settings_audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,ref TEXT NOT NULL,
        op TEXT NOT NULL,value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS settings_audit_ref ON settings_audit(ref,seq);
      CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, key TEXT NOT NULL, UNIQUE(kind,key));
      CREATE TRIGGER IF NOT EXISTS changes_tasks_insert AFTER INSERT ON tasks BEGIN
        DELETE FROM changes WHERE kind='task' AND key=NEW.id;
        INSERT INTO changes(kind,key) VALUES('task',NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS changes_tasks_update AFTER UPDATE ON tasks BEGIN
        DELETE FROM changes WHERE kind='task' AND key=NEW.id;
        INSERT INTO changes(kind,key) VALUES('task',NEW.id);
      END;
      CREATE TRIGGER IF NOT EXISTS changes_tasks_delete AFTER DELETE ON tasks BEGIN
        DELETE FROM changes WHERE kind='task' AND key=OLD.id;
        INSERT INTO changes(kind,key) VALUES('task',OLD.id);
      END;
      CREATE TRIGGER IF NOT EXISTS changes_kv_insert AFTER INSERT ON kv WHEN NEW.bucket IN ('delegations','dispatch') BEGIN
        DELETE FROM changes WHERE kind='kv:'||NEW.bucket AND key=NEW.key;
        INSERT INTO changes(kind,key) VALUES('kv:'||NEW.bucket,NEW.key);
      END;
      CREATE TRIGGER IF NOT EXISTS changes_kv_update AFTER UPDATE ON kv WHEN NEW.bucket IN ('delegations','dispatch') BEGIN
        DELETE FROM changes WHERE kind='kv:'||NEW.bucket AND key=NEW.key;
        INSERT INTO changes(kind,key) VALUES('kv:'||NEW.bucket,NEW.key);
      END;
      CREATE TRIGGER IF NOT EXISTS changes_kv_delete AFTER DELETE ON kv WHEN OLD.bucket IN ('delegations','dispatch') BEGIN
        DELETE FROM changes WHERE kind='kv:'||OLD.bucket AND key=OLD.key;
        INSERT INTO changes(kind,key) VALUES('kv:'||OLD.bucket,OLD.key);
      END;
      CREATE TRIGGER IF NOT EXISTS changes_shell_insert AFTER INSERT ON kv WHEN NEW.bucket IN ('shell-records','shell-live') BEGIN
        DELETE FROM changes WHERE kind='kv:'||NEW.bucket AND key=NEW.key;
        INSERT INTO changes(kind,key) VALUES('kv:'||NEW.bucket,NEW.key);
      END;
      CREATE TRIGGER IF NOT EXISTS changes_shell_update AFTER UPDATE ON kv WHEN NEW.bucket IN ('shell-records','shell-live') BEGIN
        DELETE FROM changes WHERE kind='kv:'||NEW.bucket AND key=NEW.key;
        INSERT INTO changes(kind,key) VALUES('kv:'||NEW.bucket,NEW.key);
      END;
      CREATE TRIGGER IF NOT EXISTS changes_shell_delete AFTER DELETE ON kv WHEN OLD.bucket IN ('shell-records','shell-live') BEGIN
        DELETE FROM changes WHERE kind='kv:'||OLD.bucket AND key=OLD.key;
        INSERT INTO changes(kind,key) VALUES('kv:'||OLD.bucket,OLD.key);
      END;
      CREATE TRIGGER IF NOT EXISTS changes_skill_audit_insert AFTER INSERT ON skill_audit BEGIN
        DELETE FROM changes WHERE kind='skill_audit' AND key=CAST(NEW.seq AS TEXT);
        INSERT INTO changes(kind,key) VALUES('skill_audit',NEW.seq);
      END;
      CREATE TRIGGER IF NOT EXISTS changes_skill_audit_delete AFTER DELETE ON skill_audit BEGIN
        DELETE FROM changes WHERE kind='skill_audit' AND key=CAST(OLD.seq AS TEXT);
        INSERT INTO changes(kind,key) VALUES('skill_audit',OLD.seq);
      END;
      INSERT INTO changes(kind,key) SELECT 'skill_audit',seq FROM skill_audit
        WHERE NOT EXISTS (SELECT 1 FROM changes WHERE kind='skill_audit') ORDER BY seq;
      PRAGMA user_version=${USER_VERSION};`
