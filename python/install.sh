#!/bin/bash

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VENV_DIR="$SCRIPT_DIR/venv"
REQUIREMENTS="$SCRIPT_DIR/requirements.txt"

echo "[netz-noe] Starting Python installation."

# Check system requirements
if ! command -v python3 >/dev/null 2>&1; then
    echo "[netz-noe] ERROR: Python 3 is not installed." >&2
    exit 1
fi

if [ ! -f "$REQUIREMENTS" ]; then
    echo "[netz-noe] ERROR: requirements.txt is missing." >&2
    exit 1
fi

# Create virtual environment
if [ ! -x "$VENV_DIR/bin/python" ]; then
    echo "[netz-noe] Creating Python virtual environment."

    if ! python3 -m venv "$VENV_DIR"; then
        echo "[netz-noe] ERROR: Unable to create virtual environment." >&2
        echo "[netz-noe] On Debian/Ubuntu, check whether python3-venv is installed." >&2
        exit 1
    fi
else
    echo "[netz-noe] Virtual environment already exists."
fi

# Install dependencies
echo "[netz-noe] Installing Python dependencies."

"$VENV_DIR/bin/python" -m pip install \
    --no-input \
    --disable-pip-version-check \
    -r "$REQUIREMENTS"

# Check dependency consistency
echo "[netz-noe] Checking Python dependencies."

"$VENV_DIR/bin/python" -m pip check

# Verify required imports
"$VENV_DIR/bin/python" -c \
    "import serial; import cryptography"

echo "[netz-noe] Python installation completed successfully."