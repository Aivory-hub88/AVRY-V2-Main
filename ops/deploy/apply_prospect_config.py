#!/usr/bin/env python3
"""Let the leads agent use the prospect tools in a Cerveau config.toml, idempotently.

  apply_prospect_config.py CONFIG [--check]

Adds the four tools to [tool_risk_tiers].reversible (a tool in neither list is denied)
and to auto_approve of [risk_profiles.agent_leads_qualifier]. Which accounts get the
tools, and how much they may spend, is enforced by the native bridge, not here.
Refuses to write anything that does not parse.
"""
import re
import sys
import tomllib

PREFIX = "aivory-native-leads-qualifier__"
TOOLS = [PREFIX + t for t in ("find_local_businesses", "company_profile", "find_company_people", "verify_work_email")]


def add(s, section, key):
    """Add the missing TOOLS to the start of a string list, wherever it wraps."""
    head = re.search(rf"^\[{re.escape(section)}\]\n", s, re.M)
    if not head:
        sys.exit(f"[{section}] not found")
    following = re.search(r"^\[", s[head.end():], re.M)
    end = head.end() + following.start() if following else len(s)
    start = re.compile(rf"^{key} = \[", re.M).search(s, head.end(), end)
    if not start:
        sys.exit(f"[{section}] {key} not found")
    current = tomllib.loads(s[start.start():s.index("]", start.end()) + 1])[key]
    missing = [t for t in TOOLS if t not in current]
    entries = "".join(f'"{t}", ' for t in missing)
    if missing and not current:
        entries = entries.rstrip(", ")
    return s[:start.end()] + entries + s[start.end():], len(missing)


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if len(args) != 1:
        sys.exit(__doc__)
    s = open(args[0]).read()
    before = tomllib.loads(s)
    out, risk = add(s, "tool_risk_tiers", "reversible")
    out, approve = add(out, "risk_profiles.agent_leads_qualifier", "auto_approve")
    after = tomllib.loads(out)
    for config in (before, after):  # nothing else may have changed
        for values in (config["tool_risk_tiers"]["reversible"], config["risk_profiles"]["agent_leads_qualifier"]["auto_approve"]):
            values[:] = [v for v in values if v not in TOOLS]
    if before != after:
        sys.exit("the edit would change something else; nothing written")
    if not risk and not approve:
        print("already applied; no change")
    elif "--check" in sys.argv:
        print(f"would add {risk} to reversible, {approve} to auto_approve")
    else:
        with open(args[0], "w") as f:
            f.write(out)
        print(f"added {risk} to reversible, {approve} to auto_approve")


if __name__ == "__main__":
    main()
