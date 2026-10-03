#!/usr/bin/env bash
# Metadata helpers for the runtime DAR cache. IDs and filenames are checked before
# writing JSON, so the tools image needs no additional JSON parser.

readonly DEX_DAR_FILE=canton-dex-ri-0.1.0.dar
readonly FAUCET_DAR_FILE=canton-dex-test-faucet-0.1.0.dar
readonly API_DAR_FILE=canton-dex-api-0.1.0.dar

dar_main_dalf() {
  unzip -p "$1" META-INF/MANIFEST.MF | awk '
    function field() {
      if (line ~ /^Main-Dalf: /) {
        count++
        main = substr(line, 12)
      }
    }
    {
      sub(/\r$/, "")
      if (substr($0, 1, 1) == " ") line = line substr($0, 2)
      else { field(); line = $0 }
    }
    END {
      field()
      if (count != 1 || main == "") exit 1
      print main
    }
  '
}

dar_package_ids() {
  local entries entry
  entries=$(unzip -Z1 "$1") || return 1
  while IFS= read -r entry; do
    case "$entry" in
      *.dalf)
        if [[ ! "$entry" =~ -([0-9a-f]{64})\.dalf$ ]]; then
          printf 'Invalid DALF filename in %s: %s\n' "$1" "$entry" >&2
          return 1
        fi
        printf '%s\n' "${BASH_REMATCH[1]}"
        ;;
    esac
  done <<< "$entries"
}

dar_descriptor() {
  local dar=$1 file=$2 main main_id entries package_ids checksum packages_json
  [[ -f "$dar" && ! -L "$dar" ]] || return 1
  unzip -tqq "$dar" >/dev/null || return 1
  main=$(dar_main_dalf "$dar") || return 1
  [[ "$main" =~ -([0-9a-f]{64})\.dalf$ ]] || return 1
  main_id=${BASH_REMATCH[1]}
  entries=$(unzip -Z1 "$dar") || return 1
  [[ $(printf '%s\n' "$entries" | awk -v main="$main" '$0 == main { count++ } END { print count + 0 }') == 1 ]] || return 1
  package_ids=$(dar_package_ids "$dar" | LC_ALL=C sort -u) || return 1
  [[ -n "$package_ids" ]] || return 1
  packages_json=$(printf '%s\n' "$package_ids" | awk 'BEGIN { printf "[" } { printf "%s\"%s\"", (NR == 1 ? "" : ","), $0 } END { printf "]" }') || return 1
  checksum=$(sha256sum -- "$dar" | cut -d' ' -f1) || return 1
  printf '{"file":"%s","sha256":"%s","mainPackageId":"%s","packageIds":%s}' \
    "$file" "$checksum" "$main_id" "$packages_json"
}

write_dar_manifest() {
  local fingerprint=$1 directory=$2 dex faucet
  [[ "$fingerprint" =~ ^[0-9a-f]{64}$ ]] || return 1
  dex=$(dar_descriptor "$directory/$DEX_DAR_FILE" "$DEX_DAR_FILE") || return 1
  faucet=$(dar_descriptor "$directory/$FAUCET_DAR_FILE" "$FAUCET_DAR_FILE") || return 1
  printf '{"schemaVersion":1,"fingerprint":"%s","dars":[%s,%s]}\n' "$fingerprint" "$dex" "$faucet"
}
