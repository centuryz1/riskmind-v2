"""A valid file hash alone cannot establish a project/model evidence relationship."""
import copy
import importlib.util
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location("verify_demo_models", ROOT / "scripts/verify-demo-models.py")
verifier = importlib.util.module_from_spec(spec)
spec.loader.exec_module(verifier)


@pytest.mark.parametrize("mutation,match", [
    ("train_split", "Input split checksum mismatch"),
    ("baseline_hash", "Project baseline identity mismatch"),
    ("verification", "Development receipt mismatch"),
])
def test_changed_project_records_cannot_borrow_a_valid_frozen_models_receipts(monkeypatch, mutation, match):
    snapshot = verifier.read_json(ROOT / "demo/manifest.json")
    model = snapshot["models"][0]
    state_path = ROOT / model["project_path"]
    read_json = verifier.read_json

    def altered(file):
        value = read_json(file)
        if file.resolve() == state_path.resolve():
            value = copy.deepcopy(value)
            version = next(version for version in value["versions"].values()
                           if version.get("baseline", {}).get("path") == str(Path(model["path"]).relative_to(model["case_path"])).replace("\\", "/"))
            if mutation == "train_split":
                version["splits"]["train"] = copy.deepcopy(version["splits"]["validation"])
            elif mutation == "baseline_hash":
                version["baseline"]["model_sha256"] = "0" * 64
            else:
                version["verification"]["metrics"]["auc"] = 0
        return value

    monkeypatch.setattr(verifier, "read_json", altered)
    with pytest.raises(ValueError, match=match):
        verifier.verify(ROOT)


@pytest.mark.parametrize("collection", ["cases", "models"])
def test_an_empty_declared_collection_is_not_a_successful_demo(monkeypatch, collection):
    read_json = verifier.read_json

    def altered(file):
        value = read_json(file)
        if file.resolve() == (ROOT / "demo/manifest.json").resolve():
            value = copy.deepcopy(value)
            value[collection] = []
        return value

    monkeypatch.setattr(verifier, "read_json", altered)
    with pytest.raises(ValueError, match="required|incomplete"):
        verifier.verify(ROOT)


def test_persistent_references_reject_absolute_paths_even_if_the_file_exists():
    file = ROOT / "README.md"
    assert file.exists()
    with pytest.raises(ValueError, match="canonical and relative"):
        verifier.case_file(ROOT, str(file.resolve()))
