#!/bin/bash
set -euo pipefail

if [[ $# -gt 1 ]]; then
    echo "Usage: $0 [browser data directory]" >&2
    exit 2
fi

browser_data=${1:-"$HOME/Library/Application Support/Google/Chrome"}
native_dir="$(cd "$(dirname "$0")" && pwd)"
build_dir="$native_dir/.build"
mkdir -p "$build_dir/swift-cache"
swiftc -swift-version 5 -module-cache-path "$build_dir/swift-cache" \
    "$native_dir/PanelHost.swift" -o "$build_dir/tab-switcher-panel-host"

python3 - "$native_dir/../extension" "$browser_data" "$build_dir/tab-switcher-panel-host" <<'PY'
import hashlib
import json
import os
import sys
from pathlib import Path

extension_path, browser_data, binary = sys.argv[1:]
path_digest = hashlib.sha256(os.fsencode(Path(extension_path).resolve())).hexdigest()
extension_id = path_digest[:32].translate(str.maketrans('0123456789abcdef', 'abcdefghijklmnop'))
host_name = 'org.teikota.brave_tab_switcher_panel'
target = Path(browser_data) / 'NativeMessagingHosts' / f'{host_name}.json'
target.parent.mkdir(parents=True, exist_ok=True)
target.write_text(json.dumps({
    'name': host_name,
    'description': 'Tab Switcher Preview macOS panel',
    'path': binary,
    'type': 'stdio',
    'allowed_origins': [f'chrome-extension://{extension_id}/'],
}, indent=2) + '\n')
print(target)
PY
