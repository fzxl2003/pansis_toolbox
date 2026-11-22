"""Every Git blog test owns a completely isolated storage tree."""
import pytest

from backend.app.core import config


@pytest.fixture(autouse=True)
def isolated_git_blog_settings(monkeypatch, tmp_path):
    original = config.get_settings()
    # Patch the shared cached Settings object for modules that imported its getter.
    monkeypatch.setattr(original, "storage_dir", tmp_path / "storage")
    monkeypatch.setattr(original, "platform_db_path", tmp_path / "storage/data/platform.db")
    monkeypatch.setattr(original, "git_blog_migration_backup_dir", tmp_path / "backups")
