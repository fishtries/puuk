import test_db_path  # noqa: F401
import os
from pathlib import Path
import shutil
import subprocess

import pytest


@pytest.fixture
def deploy(tmp_path):
    """Exercise real rsync only between two temporary directories, never over SSH."""
    rsync = shutil.which("rsync")
    if not rsync:
        pytest.skip("rsync is required for the deployment simulation")
    source = tmp_path / "source"
    remote = tmp_path / "target"
    for service in ("brain", "tg_music_bot"):
        (source / service).mkdir(parents=True)
        (source / service / "file.py").write_text("new content")
        (remote / service).mkdir(parents=True)
        (remote / service / "file.py").write_text("old")
    artwork = remote / "brain" / "artist_artwork"
    artwork.mkdir()
    (artwork / "cover.jpg").write_bytes(b"server cover")
    (remote / "brain" / "obsolete.py").write_text("old")
    script = Path(__file__).with_name("deploy.sh")
    shutil.copy2(script, source / "brain")
    commands = tmp_path / "bin"
    commands.mkdir()
    (commands / "rsync").write_text("""#!/bin/bash
set -eu
target="${!#}"
[[ "$target" == "test@fake:$TEST_TARGET/"* ]] || exit 10
echo "${target#*:}" >> "$TEST_LOG"
exec "$REAL_RSYNC" "${@:1:$#-1}" "${target#*:}"
""")
    (commands / "ssh").write_text('#!/bin/bash\necho ssh >> "$TEST_LOG"\n')
    for command in commands.iterdir():
        command.chmod(0o755)
    log = tmp_path / "calls"

    def run(*flags):
        env = dict(os.environ, SERVER_IP="fake", SERVER_USER="test",
                   REMOTE_DIR=str(remote / "brain") + "/", TEST_TARGET=str(remote),
                   PATH=str(commands) + os.pathsep + os.environ["PATH"],
                   TEST_LOG=str(log), REAL_RSYNC=rsync)
        subprocess.run(["bash", source / "brain" / script.name, *flags],
                       env=env, check=True, timeout=10)
        return log.read_text().splitlines()

    return remote, run


@pytest.mark.parametrize("flag", ["--dry-run", "-n"])
def test_dry_run_changes_neither_service_and_never_calls_ssh(deploy, flag):
    remote, run = deploy
    before = {p: p.read_bytes() for p in remote.rglob("*") if p.is_file()}
    calls = run(flag, "--delete", "--install")
    assert calls == [str(remote / service) + "/" for service in ("brain", "tg_music_bot")]
    assert {p: p.read_bytes() for p in remote.rglob("*") if p.is_file()} == before


def test_real_local_sync_preserves_artist_artwork_on_delete(deploy):
    remote, run = deploy
    calls = run("--delete")
    assert calls.count("ssh") == 2
    assert not (remote / "brain" / "obsolete.py").exists()
    assert (remote / "brain" / "artist_artwork" / "cover.jpg").read_bytes() == b"server cover"
    for service in ("brain", "tg_music_bot"):
        assert (remote / service / "file.py").read_text() == "new content"
