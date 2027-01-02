"""Run the SDK in a minimal child environment without Toolbox secrets."""

import json
import os
import sys
from pathlib import Path

from deepseek_harness import DeepSeekHarness


def main():
    data = json.load(sys.stdin)
    root = Path(__file__).parent
    patches = [str(root / "base.yml")]
    if data["ssh"]:
        patches.append(str(root / "ssh.yml"))
    url = os.environ["TOOLBOX_BRIDGE"]
    with DeepSeekHarness(
        dsh_home=os.getcwd(),
        cwd=os.getcwd(),
        runtime_cwd=os.getcwd(),
        profile="sdk-minimal",
        patches=tuple(patches),
        base_url=url,
        api_key="local-relay",
        model="deepseek-v4-flash",
    ) as h:
        session = (h.resume_session if data["resume"] else h.start_session)(data["id"])
        # Use an opaque turn marker. Only the relay has access to model inputs.
        result = session.run(data["marker"])
        if result.finish_reason == "error":
            sys.exit(2)
        print(json.dumps(result.final_response), flush=True)


if __name__ == "__main__":
    main()
