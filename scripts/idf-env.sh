# Source this file (don't execute it) to put ESP-IDF on PATH:
#   . scripts/idf-env.sh
# See docs/dev-setup.md. Override IDF_PATH / IDF_PYTHON_ENV_PATH if installed elsewhere.

export IDF_PATH="${IDF_PATH:-$HOME/esp/esp-idf}"
export IDF_PYTHON_ENV_PATH="${IDF_PYTHON_ENV_PATH:-$HOME/.espressif/python_env/idf6.1_py3.12_env}"

if [ ! -f "$IDF_PATH/export.sh" ]; then
  echo "idf-env: ESP-IDF not found at $IDF_PATH (see docs/dev-setup.md)" >&2
  return 1 2>/dev/null || exit 1
fi
if [ ! -x "$IDF_PYTHON_ENV_PATH/bin/python" ]; then
  echo "idf-env: Python env not found at $IDF_PYTHON_ENV_PATH (run install.sh, see docs/dev-setup.md)" >&2
  return 1 2>/dev/null || exit 1
fi

. "$IDF_PATH/export.sh" >/dev/null
