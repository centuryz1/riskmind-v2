"""Atomic project records tolerate short Windows sharing conflicts without hiding failures."""
import errno
from contextlib import contextmanager
import importlib
import json
import sys
from pathlib import Path

import pytest

PACK = Path(__file__).resolve().parents[2] / "capabilities/tabular-risk-modeling/scripts"


@pytest.fixture
def project_base():
    sys.path.insert(0, str(PACK))
    try:
        yield importlib.import_module("project_base")
    finally:
        sys.path.remove(str(PACK))


@pytest.mark.parametrize("winerror", [5, 32, 33])
def test_retries_short_windows_replacement_conflicts(project_base, monkeypatch, tmp_path, winerror):
    destination = tmp_path / "project.json"
    destination.write_text('{"old": true}', encoding="utf8")
    replace = Path.replace
    attempts = []
    delays = []

    def temporarily_busy(source, target):
        attempts.append(source)
        if len(attempts) < 3:
            error = PermissionError(errno.EACCES, "synthetic sharing conflict")
            error.winerror = winerror
            raise error
        return replace(source, target)

    monkeypatch.setattr(Path, "replace", temporarily_busy)
    monkeypatch.setattr(project_base.time, "sleep", delays.append)
    project_base.write_atomic(destination, {"new": True})
    assert json.loads(destination.read_text(encoding="utf8")) == {"new": True}
    assert len(attempts) == 3
    assert delays == [0.025, 0.05]
    assert list(tmp_path.glob("*.tmp")) == []


def test_permanent_windows_denial_is_bounded_and_preserves_existing_record(project_base, monkeypatch, tmp_path):
    destination = tmp_path / "project.json"
    original = '{"old": true}'
    destination.write_text(original, encoding="utf8")
    error = PermissionError(errno.EACCES, "permanent access denial")
    error.winerror = 5
    attempts = []
    delays = []

    def denied(source, target):
        attempts.append(source)
        raise error

    monkeypatch.setattr(Path, "replace", denied)
    monkeypatch.setattr(project_base.time, "sleep", delays.append)
    with pytest.raises(PermissionError) as raised:
        project_base.write_atomic(destination, {"new": True})
    assert raised.value is error
    assert len(attempts) == 6
    assert sum(delays) <= 0.6
    assert destination.read_text(encoding="utf8") == original
    assert list(tmp_path.glob("*.tmp")) == []


@pytest.mark.parametrize("error", [OSError(errno.ENOSPC, "disk full"), PermissionError(errno.EACCES, "ordinary permission denial")])
def test_other_replacement_failures_propagate_without_retry(project_base, monkeypatch, tmp_path, error):
    destination = tmp_path / "project.json"
    attempts = []
    delays = []

    def failed(source, target):
        attempts.append(source)
        raise error

    monkeypatch.setattr(Path, "replace", failed)
    monkeypatch.setattr(project_base.time, "sleep", delays.append)
    with pytest.raises(type(error)) as raised:
        project_base.write_atomic(destination, {"new": True})
    assert raised.value is error
    assert len(attempts) == 1
    assert delays == []
    assert not destination.exists()
    assert list(tmp_path.glob("*.tmp")) == []


@contextmanager
def windows_reader(path, *, directory=False):
    import ctypes
    from ctypes import wintypes
    import threading

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateFileW.argtypes = [wintypes.LPCWSTR, wintypes.DWORD, wintypes.DWORD, wintypes.LPVOID,
                                  wintypes.DWORD, wintypes.DWORD, wintypes.HANDLE]
    kernel.CreateFileW.restype = wintypes.HANDLE
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL
    # A real reader permits reads and writes while briefly denying file replacement.
    flags = 0x02000000 if directory else 0x80
    handle = kernel.CreateFileW(str(path), 0x80000000, 0x1 | 0x2, None, 3, flags, None)
    if handle == wintypes.HANDLE(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    close_errors = []

    def release():
        if not kernel.CloseHandle(handle):
            close_errors.append(ctypes.get_last_error())

    timer = threading.Timer(0.15, release)
    timer.start()
    try:
        yield
    finally:
        timer.join(timeout=2)
    assert close_errors == []


@pytest.mark.skipif(sys.platform != "win32", reason="Requires actual Windows file sharing semantics")
def test_real_windows_reader_releases_file_during_atomic_retry(project_base, tmp_path):
    destination = tmp_path / "project.json"
    destination.write_text('{"old": true}', encoding="utf8")
    with windows_reader(destination):
        project_base.write_atomic(destination, {"new": True})
    assert json.loads(destination.read_text(encoding="utf8")) == {"new": True}
    assert list(tmp_path.glob("*.tmp")) == []


def staged_model(tmp_path):
    stage = tmp_path / "staging"
    stage.mkdir()
    (stage / "model.json").write_text('{"synthetic": true}', encoding="utf8")
    (stage / "freeze.json").write_text('{"frozen": true}', encoding="utf8")
    destination = tmp_path / "models/published"
    destination.parent.mkdir()
    return stage, destination


@pytest.mark.parametrize("winerror", [5, 32, 33])
def test_directory_publication_retries_short_windows_conflicts(project_base, monkeypatch, tmp_path, winerror):
    stage, destination = staged_model(tmp_path)
    rename = Path.rename
    attempts = []
    delays = []

    def briefly_busy(source, target):
        attempts.append(source)
        if len(attempts) < 3:
            error = PermissionError(errno.EACCES, "synthetic directory sharing conflict")
            error.winerror = winerror
            raise error
        return rename(source, target)

    monkeypatch.setattr(Path, "rename", briefly_busy)
    monkeypatch.setattr(project_base.time, "sleep", delays.append)
    project_base._rename_staged_directory(stage, destination)
    assert not stage.exists()
    assert json.loads((destination / "model.json").read_text(encoding="utf8")) == {"synthetic": True}
    assert json.loads((destination / "freeze.json").read_text(encoding="utf8")) == {"frozen": True}
    assert len(attempts) == 3
    assert delays == [0.025, 0.05]


def test_permanent_directory_denial_keeps_frozen_staging_for_recovery(project_base, monkeypatch, tmp_path):
    stage, destination = staged_model(tmp_path)
    error = PermissionError(errno.EACCES, "permanent directory denial")
    error.winerror = 5
    attempts = []
    delays = []

    def denied(source, target):
        attempts.append(source)
        raise error

    monkeypatch.setattr(Path, "rename", denied)
    monkeypatch.setattr(project_base.time, "sleep", delays.append)
    with pytest.raises(PermissionError) as raised:
        project_base._rename_staged_directory(stage, destination)
    assert raised.value is error
    assert len(attempts) == 6
    assert sum(delays) <= 0.6
    assert (stage / "freeze.json").is_file()
    assert not destination.exists()


@pytest.mark.parametrize("error", [OSError(errno.ENOSPC, "disk full"), PermissionError(errno.EACCES, "ordinary permission denial")])
def test_other_directory_failures_are_not_retried_or_hidden(project_base, monkeypatch, tmp_path, error):
    stage, destination = staged_model(tmp_path)
    attempts = []
    delays = []

    def failed(source, target):
        attempts.append(source)
        raise error

    monkeypatch.setattr(Path, "rename", failed)
    monkeypatch.setattr(project_base.time, "sleep", delays.append)
    with pytest.raises(type(error)) as raised:
        project_base._rename_staged_directory(stage, destination)
    assert raised.value is error
    assert len(attempts) == 1
    assert delays == []
    assert (stage / "freeze.json").is_file()
    assert not destination.exists()


@pytest.mark.parametrize("occupied", ["empty", "frozen"])
def test_directory_publication_does_not_replace_an_existing_target(project_base, tmp_path, occupied):
    stage, destination = staged_model(tmp_path)
    destination.mkdir()
    if occupied == "frozen":
        (destination / "model.json").write_text("existing frozen model", encoding="utf8")
    with pytest.raises(FileExistsError):
        project_base._rename_staged_directory(stage, destination)
    assert (stage / "freeze.json").is_file()
    if occupied == "frozen":
        assert (destination / "model.json").read_text(encoding="utf8") == "existing frozen model"
    else:
        assert list(destination.iterdir()) == []


def test_a_target_created_during_retry_is_preserved(project_base, monkeypatch, tmp_path):
    stage, destination = staged_model(tmp_path)
    attempts = []

    def concurrent_publication(source, target):
        attempts.append(source)
        destination.mkdir()
        (destination / "model.json").write_text("concurrent frozen model", encoding="utf8")
        error = PermissionError(errno.EACCES, "temporary conflict")
        error.winerror = 5
        raise error

    monkeypatch.setattr(Path, "rename", concurrent_publication)
    monkeypatch.setattr(project_base.time, "sleep", lambda duration: None)
    with pytest.raises(FileExistsError):
        project_base._rename_staged_directory(stage, destination)
    assert len(attempts) == 1
    assert (destination / "model.json").read_text(encoding="utf8") == "concurrent frozen model"
    assert (stage / "freeze.json").is_file()


@pytest.mark.skipif(sys.platform != "win32", reason="Requires actual Windows directory sharing semantics")
def test_real_windows_directory_reader_releases_staging_during_publication(project_base, monkeypatch, tmp_path):
    stage, destination = staged_model(tmp_path)
    rename = Path.rename
    attempts = []

    def actual_rename(source, target):
        attempts.append(source)
        return rename(source, target)

    monkeypatch.setattr(Path, "rename", actual_rename)
    with windows_reader(stage, directory=True):
        project_base._rename_staged_directory(stage, destination)
    assert len(attempts) >= 2
    assert not stage.exists()
    assert (destination / "freeze.json").is_file()
