"""Idempotent schema for each user-owned Git blog database."""
import sqlite3

def init_schema(conn: sqlite3.Connection) -> None:
    conn.executescript("""
      CREATE TABLE IF NOT EXISTS git_blog_pending_files (
        path TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS git_blog_blogs (
        id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, name TEXT NOT NULL,
        slug TEXT NOT NULL UNIQUE, repo_url TEXT NOT NULL, branch TEXT NOT NULL,
        content_root TEXT NOT NULL DEFAULT '', sync_interval_minutes INTEGER NOT NULL,
        config_json TEXT NOT NULL DEFAULT '{}', effective_config_json TEXT NOT NULL DEFAULT '{}', token_encrypted TEXT NOT NULL DEFAULT '', github_key_id TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1, auto_sync_enabled INTEGER NOT NULL DEFAULT 1,
        visibility TEXT NOT NULL DEFAULT 'public', share_enabled INTEGER NOT NULL DEFAULT 0,
        everyone_can_share INTEGER NOT NULL DEFAULT 1,
        current_commit TEXT NOT NULL DEFAULT '',
        render_fingerprint TEXT NOT NULL DEFAULT '',
        sync_status TEXT NOT NULL DEFAULT 'pending', last_error TEXT NOT NULL DEFAULT '',
        last_success_at TEXT, last_attempt_at TEXT, next_sync_at TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS git_blog_articles (
        blog_id TEXT NOT NULL, slug TEXT NOT NULL, source_path TEXT NOT NULL,
        title TEXT NOT NULL, summary TEXT NOT NULL, author TEXT NOT NULL,
        published_at TEXT NOT NULL, updated_at TEXT NOT NULL, tags_json TEXT NOT NULL,
        cover_path TEXT NOT NULL DEFAULT '', html TEXT NOT NULL, plain_text TEXT NOT NULL,
        PRIMARY KEY(blog_id, slug), UNIQUE(blog_id, source_path)
      );
      CREATE TABLE IF NOT EXISTS git_blog_assets (
        blog_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(blog_id, path)
      );
      CREATE TABLE IF NOT EXISTS git_blog_runs (
        id TEXT PRIMARY KEY, blog_id TEXT NOT NULL, status TEXT NOT NULL, commit_hash TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '', warnings_json TEXT NOT NULL DEFAULT '[]', started_at TEXT NOT NULL, finished_at TEXT
      );
      CREATE TABLE IF NOT EXISTS git_blog_snapshots (
        blog_id TEXT NOT NULL, commit_hash TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(blog_id, commit_hash)
      );
      CREATE TABLE IF NOT EXISTS git_blog_themes (
        id TEXT PRIMARY KEY, owner_user_id TEXT NOT NULL, name TEXT NOT NULL,
        filename TEXT NOT NULL, css BLOB NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(owner_user_id, name)
      );
      CREATE TABLE IF NOT EXISTS git_blog_access_logs (
        id TEXT PRIMARY KEY, blog_id TEXT NOT NULL, requested_at TEXT NOT NULL,
        path TEXT NOT NULL, method TEXT NOT NULL, status_code INTEGER NOT NULL,
        article_slug TEXT NOT NULL DEFAULT '', remote_address TEXT NOT NULL DEFAULT '',
        user_agent TEXT NOT NULL DEFAULT '', referrer TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS git_blog_access_users (
        blog_id TEXT NOT NULL, user_id TEXT NOT NULL, can_share INTEGER NOT NULL DEFAULT 0,
        granted_at TEXT NOT NULL, PRIMARY KEY(blog_id, user_id)
      );
      CREATE TABLE IF NOT EXISTS git_blog_access_passwords (
        id TEXT PRIMARY KEY, blog_id TEXT NOT NULL, label TEXT NOT NULL,
        password_hash TEXT NOT NULL, password_salt TEXT NOT NULL,
        can_share INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS git_blog_access_sessions (
        blog_id TEXT NOT NULL, visitor_hash TEXT NOT NULL, password_id TEXT NOT NULL,
        expires_at TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(blog_id, visitor_hash)
      );
      CREATE TABLE IF NOT EXISTS git_blog_shares (
        id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, blog_id TEXT NOT NULL,
        article_slug TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'document',
        password_hash TEXT NOT NULL DEFAULT '', password_salt TEXT NOT NULL DEFAULT '',
        password_version INTEGER NOT NULL DEFAULT 0, expires_at TEXT, max_views INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1, created_by_type TEXT NOT NULL,
        created_by_label TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS git_blog_share_visitors (
        share_id TEXT NOT NULL, visitor_hash TEXT NOT NULL,
        first_opened_at TEXT NOT NULL, last_opened_at TEXT NOT NULL,
        PRIMARY KEY(share_id, visitor_hash)
      );
      CREATE TABLE IF NOT EXISTS git_blog_share_unlocks (
        share_id TEXT NOT NULL, visitor_hash TEXT NOT NULL, password_version INTEGER NOT NULL,
        expires_at TEXT NOT NULL, PRIMARY KEY(share_id, visitor_hash)
      );
      CREATE INDEX IF NOT EXISTS idx_git_blog_articles_date ON git_blog_articles(blog_id, published_at DESC);
      CREATE INDEX IF NOT EXISTS idx_git_blog_runs_blog ON git_blog_runs(blog_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_git_blog_snapshots_blog ON git_blog_snapshots(blog_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_git_blog_themes_owner ON git_blog_themes(owner_user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_git_blog_access_logs_blog ON git_blog_access_logs(blog_id, requested_at DESC);
      CREATE INDEX IF NOT EXISTS idx_git_blog_access_users_blog ON git_blog_access_users(blog_id);
      CREATE INDEX IF NOT EXISTS idx_git_blog_access_passwords_blog ON git_blog_access_passwords(blog_id);
      CREATE INDEX IF NOT EXISTS idx_git_blog_shares_blog ON git_blog_shares(blog_id, created_at DESC);
    """)
    columns = {row["name"] for row in conn.execute("PRAGMA table_info(git_blog_blogs)").fetchall()}
    if "effective_config_json" not in columns:
        conn.execute("ALTER TABLE git_blog_blogs ADD COLUMN effective_config_json TEXT NOT NULL DEFAULT '{}'")
    if "github_key_id" not in columns:
        conn.execute("ALTER TABLE git_blog_blogs ADD COLUMN github_key_id TEXT NOT NULL DEFAULT ''")
    if "auto_sync_enabled" not in columns:
        conn.execute("ALTER TABLE git_blog_blogs ADD COLUMN auto_sync_enabled INTEGER NOT NULL DEFAULT 1")
    if "render_fingerprint" not in columns:
        conn.execute("ALTER TABLE git_blog_blogs ADD COLUMN render_fingerprint TEXT NOT NULL DEFAULT ''")
    if "visibility" not in columns:
        conn.execute("ALTER TABLE git_blog_blogs ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'")
    if "share_enabled" not in columns:
        conn.execute("ALTER TABLE git_blog_blogs ADD COLUMN share_enabled INTEGER NOT NULL DEFAULT 0")
    if "everyone_can_share" not in columns:
        conn.execute("ALTER TABLE git_blog_blogs ADD COLUMN everyone_can_share INTEGER NOT NULL DEFAULT 0")
        conn.execute("UPDATE git_blog_blogs SET everyone_can_share=1 WHERE visibility='public'")
    conn.commit()


