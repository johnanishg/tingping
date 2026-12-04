from __future__ import annotations

import sys
from pathlib import Path

# Make tests/ importable (contract_fixtures, helpers) without installing it as a package.
sys.path.insert(0, str(Path(__file__).resolve().parent))
