"""Cross-check libscte35 against threefive, in both directions.

usage: crosscheck.py PATH/TO/scte35-cli
Exit 77 (skipped) when threefive is not importable. Set THREEFIVE_PATH to a
directory holding a `pip install --target` copy of it.
"""
import json
import os
import subprocess
import sys

if os.environ.get("THREEFIVE_PATH"):
    sys.path.insert(0, os.environ["THREEFIVE_PATH"])
try:
    from threefive import Cue
    from threefive.commands import SpliceInsert, TimeSignal
    from threefive.descriptors import SegmentationDescriptor
except ImportError:
    print("threefive not available: skipped")
    sys.exit(77)

CLI = sys.argv[1]
failures = 0


def cli(*args):
    return subprocess.run([CLI, *args], check=True, capture_output=True,
                          text=True).stdout.strip()


def check(name, cond, detail=""):
    global failures
    if not cond:
        failures += 1
        print(f"FAIL {name} {detail}")
    else:
        print(f"ok   {name}")


def tf_decode(b64):
    cue = Cue(b64)
    cue.decode()
    return cue.get()


# --- ours -> threefive ---------------------------------------------------
b64 = cli("encode", "insert", "--id", "77", "--pts-ms", "123456",
          "--duration-ms", "30000", "--auto-return")
d = tf_decode(b64)
c = d["command"]
check("insert->tf type", c["command_type"] == 5)
check("insert->tf id", c["splice_event_id"] == 77, c)
check("insert->tf out", c["out_of_network_indicator"] is True)
check("insert->tf pts", abs(c["pts_time"] - 123.456) < 1e-6, c["pts_time"])
check("insert->tf dur", abs(c["break_duration"] - 30.0) < 1e-6)
check("insert->tf auto", c["break_auto_return"] is True)
check("insert->tf crc", d["info_section"]["crc"] is not None)

b64 = cli("encode", "insert", "--id", "78", "--in", "--immediate")
c = tf_decode(b64)["command"]
check("insert-in->tf immediate", c["splice_immediate_flag"] is True, c)
check("insert-in->tf in", c["out_of_network_indicator"] is False)

b64 = cli("encode", "time_signal", "--pts-ms", "5000", "--id", "9",
          "--seg-type", "0x34", "--duration-ms", "15000")
d = tf_decode(b64)
check("ts->tf pts", abs(d["command"]["pts_time"] - 5.0) < 1e-6)
seg = d["descriptors"][0]
check("ts->tf seg type", seg["segmentation_type_id"] == 0x34, seg)
check("ts->tf seg dur", abs(seg["segmentation_duration"] - 15.0) < 1e-6)
check("ts->tf seg id", int(seg["segmentation_event_id"], 16) == 9)

# --- threefive -> ours ---------------------------------------------------
cue = Cue()
cmd = SpliceInsert()
cmd.splice_event_id = 4242
cmd.splice_event_cancel_indicator = False
cmd.out_of_network_indicator = True
cmd.program_splice_flag = True
cmd.duration_flag = True
cmd.splice_immediate_flag = False
cmd.event_id_compliance_flag = True
cmd.time_specified_flag = True
cmd.pts_time = 10.5
cmd.break_auto_return = True
cmd.break_duration = 60.0
cmd.unique_program_id = 1
cmd.avail_num = 0
cmd.avails_expected = 0
cue.command = cmd
b64 = cue.encode()
ours = json.loads(cli("decode", b64))
check("tf->ours insert id", ours["event_id"] == 4242, ours)
check("tf->ours insert pts", ours["pts_time"] == 945000)
check("tf->ours insert dur", ours["duration_ms"] == 60000)
check("tf->ours break start", ours["break_start"] is True)

for vec in [
    # Sample sections published with threefive and SCTE 35 2022 section 14.
    "/DA0AAAAAAAA///wBQb+cr0AUAAeAhxDVUVJSAAAjn/PAAGlmbAICAAAAAAsoKGKNAIAmsnRfg==",
    "/DAvAAAAAAAA///wFAVIAACPf+/+c2nALv4AUsz1AAAAAAAKAAhDVUVJAAABNWLbowo=",
]:
    try:
        ref = tf_decode(vec)
    except Exception as e:  # not a valid vector: report, do not count
        print(f"skip vector (threefive cannot decode): {e}")
        continue
    out = subprocess.run([CLI, "decode", vec], capture_output=True, text=True)
    ours = json.loads(out.stdout) if out.stdout else {}
    check(f"vector {vec[:16]} decodes", out.returncode == 0, out.stderr)
    check(f"vector {vec[:16]} command",
          ours.get("command_type") == ref["command"]["command_type"])

sys.exit(1 if failures else 0)
