#!/usr/bin/env bash
set -euo pipefail

expected_team_id="FWJYW4S8P8"
expected_authority="Developer ID Application: OpenClaw Foundation (${expected_team_id})"
trusted_team_id="${OPENCLAW_FACETIME_TRUSTED_TEAM_ID:-}"

report_signing=false
if [[ "${1:-}" == "--report-signing" ]]; then
  report_signing=true
  shift
fi
if [[ $# -ne 1 ]]; then
  echo "Usage: $0 [--report-signing] <FaceTimeHelper.dylib>" >&2
  exit 2
fi

helper_path=$1
if [[ -L "${helper_path}" || ! -f "${helper_path}" ]]; then
  echo "FaceTime helper must be a regular non-symlink file: ${helper_path}" >&2
  exit 1
fi

developer_id_requirement="anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = \"${expected_team_id}\" and certificate leaf[subject.CN] = \"${expected_authority}\""
verify_foundation() {
  if ! /usr/bin/codesign --verify --strict \
    --test-requirement="=${developer_id_requirement}" "${helper_path}"; then
    echo "FaceTime helper is not signed by ${expected_authority}" >&2
    return 1
  fi

  if ! /usr/bin/codesign --verify --strict --check-notarization \
    -R=notarized "${helper_path}"; then
    echo "FaceTime helper does not have an accepted Apple notarization ticket" >&2
    return 1
  fi
}

if [[ -z "${trusted_team_id}" ]]; then
  verify_foundation
  if "${report_signing}"; then echo foundation; fi
  exit 0
fi

if [[ ! "${trusted_team_id}" =~ ^[ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789]{10}$ ]]; then
  echo "FaceTime helper trusted team ID must be 10 uppercase alphanumeric characters" >&2
  exit 1
fi

if verify_foundation >/dev/null 2>&1; then
  if "${report_signing}"; then echo foundation; fi
  exit 0
fi

local_requirement="anchor apple generic and certificate leaf[subject.OU] = \"${trusted_team_id}\""
if ! /usr/bin/codesign --verify --strict \
  --test-requirement="=${local_requirement}" "${helper_path}" >/dev/null 2>&1; then
  echo "FaceTime helper failed both Foundation and configured-team signature verification" >&2
  exit 1
fi

echo "Warning: accepting locally signed FaceTime helper (team ${trusted_team_id})" >&2
if "${report_signing}"; then echo local; fi
