#!/usr/bin/env python3
"""Compare local llama.cpp direct and router modes without downloading or touching production."""
import argparse
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import time
import urllib.request

def request(port, path, body=None, timeout=3):
    data = None if body is None else json.dumps(body).encode()
    req = urllib.request.Request(f"http://127.0.0.1:{port}{path}", data=data,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as res:
        return json.load(res)

def snapshot(pid):
    info = {"seconds": time.monotonic()}
    for key in ("memory", "io"):
        info[f"pressure_{key}"] = Path(f"/proc/pressure/{key}").read_text()
    try:
        info["gpu"] = subprocess.run(["nvidia-smi", "--query-gpu=memory.used,memory.total,utilization.gpu",
            "--format=csv,noheader,nounits"], text=True, capture_output=True, timeout=3).stdout.strip()
    except (subprocess.TimeoutExpired, OSError) as error:
        info["gpu_error"] = str(error)
    info["processes"] = subprocess.run(["ps", "-o", "pid,ppid,stat,etime,pcpu,rss,wchan:32,args",
        "-p", str(pid), "--ppid", str(pid)], text=True, capture_output=True).stdout
    for child in [pid, *map(int, subprocess.run(["pgrep", "-P", str(pid)], text=True,
                                    capture_output=True).stdout.split())]:
        try:
            info[f"proc_{child}_io"] = Path(f"/proc/{child}/io").read_text()
        except OSError:
            pass
    return info

def compare(entry, out, mode, port, deadline):
    # Derive checkpoint and launch settings from the selected, existing direct registration.
    model = entry["model"]
    original = entry["args"]
    checkpoint = Path(original[original.index("--model") + 1])
    assert checkpoint.is_file()
    args = list(original)
    for key in ("--model", "--alias", "--port", "--sleep-idle-seconds"):
        i = args.index(key)
        del args[i:i+2]
    args += ["--port", str(port), "--sleep-idle-seconds", "10", "--verbose"]
    log = out / f"{mode}.log"
    events = out / f"{mode}.jsonl"
    def emit(event, **values):
        row = {"event": event, "elapsed_s": round(time.monotonic() - start, 3), **values}
        with events.open("a") as fp:
            fp.write(json.dumps(row) + "\n")
        print(mode, row["event"], row["elapsed_s"], values.get("error", ""), flush=True)
    if mode == "router":
        preset = out / "models.ini"
        preset.write_text(f"version = 1\n[{model}]\nmodel = {checkpoint}\n")
        args += ["--models-preset", str(preset), "--models-max", "1", "--no-models-autoload"]
    else:
        args += ["--model", str(checkpoint), "--alias", model]
    env = {k: os.environ[k] for k in ("PATH","HOME","USER","LD_LIBRARY_PATH","CUDA_VISIBLE_DEVICES") if k in os.environ}
    # Isolate native cache so this test does not add unrelated models or download files.
    cache = out / "cache"
    cache.mkdir(exist_ok=True)
    env["LLAMA_CACHE"] = str(cache)
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", port))
    start = time.monotonic()
    with log.open("wb") as stream:
        proc = subprocess.Popen([entry["executable"], *args], env=env, stdout=stream, stderr=stream,
                                start_new_session=True)
        try:
            emit("spawn", pid=proc.pid, args=args, snapshot=snapshot(proc.pid))
            last = 0
            load_requested = False
            while time.monotonic() - start < deadline:
                if proc.poll() is not None:
                    raise RuntimeError(f"server exited {proc.returncode}")
                try:
                    data = request(port, "/v1/models")
                    card = next(c for c in data["data"] if c["id"] == model)
                    if mode == "router" and not load_requested:
                        emit("inventory", card=card)
                        request(port, "/models/load", {"model": model}, timeout=30)
                        emit("load_requested")
                        load_requested = True
                    if mode == "router" and card.get("status",{}).get("value") != "loaded":
                        raise RuntimeError("loading")
                    if mode != "router" and request(port, "/health").get("status") != "ok":
                        raise RuntimeError("loading")
                    emit("ready", card=card, snapshot=snapshot(proc.pid))
                    break
                except (OSError, ValueError, KeyError, StopIteration, RuntimeError) as e:
                    if time.monotonic() - start - last >= 10:
                        emit("startup_sample", error=str(e), snapshot=snapshot(proc.pid))
                        last = time.monotonic() - start
                    time.sleep(0.5)
            else:
                raise TimeoutError("startup deadline")
            req = {"model": model, "state": {"question": "Should a verified typo correction require approval?"},
                   "questions": {name: {"type": "score", "instructions": name,
                                      "criteria": ["none","low","moderate","high","extreme"]}
                                 for name in ("evidence","reach","contract","surface","ambiguity")}}
            for phase in ("first", "warm", "reload"):
                if phase == "reload":
                    time.sleep(13)
                    emit("idle", snapshot=snapshot(proc.pid))
                t = time.monotonic()
                result = request(port, "/v1/systemone", req, timeout=60)
                assert result.get("model") == model and set(result["answers"]) == set(req["questions"])
                for answer in result["answers"].values():
                    p = answer["probabilities"]
                    assert abs(sum(p.values())-1) <= .02
                    assert abs(sum(int(i)*v for i,v in p.items())-answer["score"]) <= .02
                emit(phase, latency_s=round(time.monotonic()-t,3), result=result, snapshot=snapshot(proc.pid))
            emit("pass")
            return True
        except Exception as e:
            emit("failure", error=repr(e), snapshot=snapshot(proc.pid))
            return False
        finally:
            if proc.poll() is None:
                os.killpg(proc.pid, signal.SIGTERM)
                try:
                    proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait()

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--registry", type=Path, required=True)
    parser.add_argument("--model", required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--mode", choices=["router","direct"], required=True)
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--deadline", type=int, default=240)
    opt = parser.parse_args()
    entry = next(e for e in json.loads(opt.registry.read_text())["runtimes"] if e.get("model") == opt.model)
    opt.output.mkdir(parents=True, exist_ok=True)
    if (opt.output / f"{opt.mode}.jsonl").exists():
        parser.error("use a new output directory for each attempt")
    raise SystemExit(0 if compare(entry, opt.output, opt.mode, opt.port, opt.deadline) else 1)
