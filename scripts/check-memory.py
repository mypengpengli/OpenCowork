"""Exercise native memory with disposable workspaces and a loopback provider."""

import http.client
import http.server
import io
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import urlencode
import zipfile


def pdf_fixture(text):
    stream = f"BT /F1 12 Tf 20 150 Td ({text}) Tj ET".encode() if text else b"20 150 40 25 re f"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
        f"<< /Length {len(stream)} >>\nstream\n".encode() + stream + b"\nendstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
    ]
    output = bytearray(b"%PDF-1.4\n")
    positions = [0]
    for number, value in enumerate(objects, 1):
        positions.append(len(output))
        output.extend(f"{number} 0 obj\n".encode() + value + b"\nendobj\n")
    xref = len(output)
    output.extend(f"xref\n0 {len(positions)}\n0000000000 65535 f \n".encode())
    output.extend(b"".join(f"{pos:010} 00000 n \n".encode() for pos in positions[1:]))
    output.extend(f"trailer\n<< /Size {len(positions)} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF".encode())
    return bytes(output)


def docx_fixture(days):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as packed:
        packed.writestr("word/document.xml",
            '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
            '<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>采购条款</w:t></w:r></w:p>'
            '<w:tbl><w:tr><w:tc><w:p><w:r>'
            f'<w:t>尾款在验收后{days}天支付，按双方确认。</w:t>'
            '</w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>')
    return buffer.getvalue()


def run(executable):
    received = []
    attempts = []

    class Model(http.server.BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_POST(self):
            request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            received.append(request)
            messages = request["messages"]
            user = next((item["content"] for item in reversed(messages) if item["role"] == "user"), "")
            if not request.get("stream"):
                durable = isinstance(user, str) and user.startswith("尾款约定")
                if "恢复样例" in str(user):
                    time.sleep(2)
                if "重试样例" in str(user):
                    attempts.append(user)
                    if len(attempts) == 1:
                        self.send_error(500, "Fixture temporary failure")
                        return
                notes = [{"title": "审查尾款", "fact": user, "evidence": user}] if durable else []
                notes.append({"title": "Phantom", "fact": "Unfounded", "evidence": "不存在的证据"})
                body = json.dumps({"choices": [{"message": {"content": json.dumps({"notes": notes}, ensure_ascii=False)}}]}).encode()
                mime = "application/json"
            else:
                content = {"content": "验证通过"}
                finish = "stop"
                if isinstance(user, str) and "运行日志样例" in user and not any(m["role"] == "tool" for m in messages):
                    command = "Write-Output 'OpenCowork build-log-marker os error 5'; exit 5" if os.name == "nt" else "printf 'OpenCowork build-log-marker os error 5\\n'; exit 5"
                    content = {"tool_calls": [{"index": 0, "id": "fixture-bash", "type": "function",
                        "function": {"name": "bash", "arguments": json.dumps({"command": command})}}]}
                    finish = "tool_calls"
                if user == "后台进程日志样例":
                    outputs = [m for m in messages if m["role"] == "tool"]
                    if not outputs:
                        command = "Write-Output 'process-output-fixture'; exit 7" if os.name == "nt" else "printf 'process-output-fixture\\n'; exit 7"
                        args = {"action": "start", "command": command, "pty": False}
                    elif len(outputs) == 1:
                        args = {"action": "inspect", "id": json.loads(outputs[0]["content"])["id"], "waitMs": 8000}
                    else:
                        args = None
                    if args:
                        content = {"tool_calls": [{"index": 0, "id": f"fixture-process-{len(outputs)}", "type": "function",
                            "function": {"name": "Process", "arguments": json.dumps(args)}}]}
                        finish = "tool_calls"
                if isinstance(user, str) and "只调用检索工具" in user and not any(m["role"] == "tool" for m in messages):
                    content = {"tool_calls": [{"index": 0, "id": "fixture-search", "type": "function",
                        "function": {"name": "search_materials", "arguments": json.dumps({"query": "尾款"})}}]}
                    finish = "tool_calls"
                if isinstance(user, str) and user.startswith("打开主题页 ") and not any(m["role"] == "tool" for m in messages):
                    content = {"tool_calls": [{"index": 0, "id": "fixture-wiki", "type": "function",
                        "function": {"name": "open_memory_page", "arguments": json.dumps({"relativePath": user.split(" ", 1)[1]})}}]}
                    finish = "tool_calls"
                delta = {"choices": [{"index": 0, "delta": content, "finish_reason": finish}]}
                if user == "半截回答样例":
                    delta["choices"][0]["finish_reason"] = None
                    body = f"data: {json.dumps(delta)}\n\n".encode()
                else:
                    body = f"data: {json.dumps(delta)}\n\ndata: [DONE]\n\n".encode()
                mime = "text/event-stream"
            self.send_response(200)
            self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Model) as provider:
        threading.Thread(target=provider.serve_forever, daemon=True).start()
        try:
            verify_memory(executable, provider.server_port, received)
        finally:
            provider.shutdown()


def verify_memory(executable, provider_port, received):
    with tempfile.TemporaryDirectory(prefix="cowork-memory-") as temporary:
        root = Path(temporary)
        config, main, other = (root / name for name in ("data", "main", "AS"))
        config.mkdir()
        settings = {
            "model": "memory-fixture",
            "permissionMode": "danger-full-access",
            "provider": {
                "name": "Memory fixture",
                "apiKeyEnv": "OPENCOWORK_MEMORY_TEST_KEY",
                "baseUrl": f"http://127.0.0.1:{provider_port}/v1",
                "maxRetries": 0,
            },
        }
        for project in (main, other):
            (project / ".opencowork").mkdir(parents=True)
            (project / ".opencowork/settings.json").write_text(json.dumps(settings), encoding="utf-8")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env = {key: value for key, value in os.environ.items() if not key.startswith("OPENCOWORK_")}
        env.update(
            OPENCOWORK_CONFIG_HOME=str(config),
            OPENCOWORK_SHELL_PORT=str(port),
            OPENCOWORK_MEMORY_TEST_KEY="fixture-only",
            NO_PROXY="localhost,127.0.0.1",
        )

        def api(path, data=None, *, workspace=None, expected=200, method=None):
            connection = http.client.HTTPConnection("127.0.0.1", port, timeout=25)
            headers = {"Content-Type": "application/json"}
            if workspace:
                headers["X-OpenCowork-Workspace"] = workspace
            try:
                if isinstance(data, bytes):
                    headers["Content-Type"] = "application/octet-stream"
                    body = data
                else:
                    body = json.dumps(data) if data is not None else None
                connection.request(method or ("GET" if data is None else "POST"), path, body, headers)
                response = connection.getresponse()
                body = response.read()
                assert response.status == expected, (path, response.status, body)
            finally:
                connection.close()
            if path.endswith("/original"):
                return body
            if path != "/api/chat" or expected != 200:
                return json.loads(body) if body else None
            stream = [json.loads(line) for line in body.splitlines()]
            assert any(event.get("event", {}).get("type") == "assistant_text_delta" for event in stream), stream
            return next(event["response"] for event in stream if event["type"] == "complete")

        def start():
            process = subprocess.Popen(
                [executable], cwd=main, env=env,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            try:
                for _ in range(100):
                    try:
                        api("/api/health", expected=204)
                        return process
                    except OSError:
                        assert process.poll() is None, "Shell exited during startup"
                        time.sleep(0.1)
                raise AssertionError("Shell did not start")
            except BaseException:
                process.terminate()
                process.wait(timeout=10)
                raise

        def prompt(workspace, question):
            result = api("/api/chat", {"input": question}, workspace=workspace)
            assert result["status"] == "completed", result
            chat = next(item for item in reversed(received) if item.get("stream"))
            return result, json.dumps(chat["messages"], ensure_ascii=False)

        def wait_for(path, predicate, workspace=None):
            deadline = time.monotonic() + 20
            while time.monotonic() < deadline:
                data = api(path, workspace=workspace)
                if predicate(data):
                    return data
                time.sleep(0.1)
            raise AssertionError((path, data))

        rule = "本项目发布 Windows 版时，只提供一个安装包。"
        fixed = "打包产物一律使用 Release 构建。"
        personal = "解释软件时先举具体例子。"
        legacy = "尾款在验收后四十五天支付。"
        process = start()
        try:
            def upload(name, body):
                return api("/api/materials?" + urlencode({"name": name}), body)

            old_docx = upload("采购合同.docx", docx_fixture(30))
            new_docx = upload("采购合同.docx", docx_fixture(45))
            assert old_docx["document"] == new_docx["document"] and old_docx["id"] != new_docx["id"]
            assert new_docx["status"] == "ready"
            pdf = pdf_fixture("Final payment after inspection")
            pdf_record = upload("evidence.pdf", pdf)
            assert pdf_record["status"] == "ready", pdf_record
            assert upload("scanned.pdf", pdf_fixture(""))["status"] == "needs_ocr"
            found = api("/api/materials/search?" + urlencode({"q": "尾款"}))
            assert len(found) == 1 and "45天" in found[0]["text"] and "表格 1" in found[0]["location"], found
            old_hits = api("/api/materials/search?" + urlencode({"q": "尾款", "versionId": old_docx["id"]}))
            assert "30天" in old_hits[0]["text"]
            indexed = upload("build.log", ("编译正常\n" * 1200 + "故障：拒绝访问 os error 5\n").encode())
            assert indexed["snippets"] > 50
            assert api(f"/api/materials/{pdf_record['id']}/original") == pdf
            assert api("/api/materials/search?" + urlencode({"q": "拒绝访问"}))[0]["name"] == "build.log"
            response = api("/api/slash", {"input": f"/remember {rule}"})
            document = response["memory"]
            location = Path(document["path"])
            assert rule in location.read_text(encoding="utf-8")
            assert document["relativePath"].startswith("notes/")
            duplicate = api("/api/slash", {"input": f"/remember {rule}"})["memory"]
            assert Path(duplicate["path"]) == location
            assert len(list(location.parent.glob("*.md"))) == 1

            memory_root = location.parent.parent
            old_note = memory_root / "misc.md"
            old_note.write_text(f"# Miscellaneous\n\n{legacy}\n", encoding="utf-8")
            os.utime(old_note, (100, 100))
            for index in range(205):
                (memory_root / f"unrelated-{index}.md").write_text("UI color settings.", encoding="utf-8")
            (memory_root / ".history").mkdir()
            (memory_root / ".history/retired.md").write_text("尾款在验收后十天支付。", encoding="utf-8")

            pinned = api("/api/memory/remember", {"destination": "projectFixed", "content": fixed})
            assert pinned["document"]["relativePath"] == "MEMORY.md"
            api("/api/slash", {"input": f"/remember --personal {personal}"})
            assert personal in (config / "memory/USER.md").read_text(encoding="utf-8")

            request = {"scope": "project", "relativePath": "MEMORY.md"}
            revision = api("/api/memory/read", request)["revision"]
            api("/api/slash", {"input": "/remember --pin 生成产物后验证安装。"})
            api("/api/memory/save", dict(request, content="stale", expectedRevision=revision), expected=409)
            assert fixed in Path(pinned["document"]["path"]).read_text(encoding="utf-8")
            documents = api("/api/memory?" + urlencode({"q": "四十五天"}))["documents"]
            assert [item["relativePath"] for item in documents] == ["misc.md"]
            assert not received, "Explicit saves and settings search must not call the model"
        finally:
            process.terminate()
            process.wait(timeout=10)

        process = start()
        try:
            first = api("/api/workspaces")[0]["id"]
            second = api("/api/workspaces/open", {"path": str(other)})["id"]
            question = "Windows 安装包应该发几个？"
            turn, main_request = prompt(first, question)
            assert rule in main_request and fixed in main_request and personal in main_request
            source = {
                "destination": "projectNote",
                "content": "曾核对 Windows 安装包发布数量。",
                "sessionId": turn["sessionId"],
                "sourceMessageIndex": 0,
                "sourceText": question,
            }
            api("/api/memory/remember", dict(source, sourceText="Unrelated message"), workspace=first, expected=400)
            sourced = api("/api/memory/remember", source, workspace=first)
            assert sourced["document"]["sourceSession"] == turn["sessionId"]
            assert "source_message_digest:" in sourced["content"]
            api("/api/memory/remember", source, workspace=second, expected=400)
            _, other_request = prompt(second, question)
            assert rule not in other_request and fixed not in other_request and personal in other_request
            _, evidence = prompt(first, "合同的尾款什么时候支付？")
            assert legacy in evidence and "尾款在验收后十天支付" not in evidence
            assert "45天" in evidence and "30天" not in evidence and "@material/" in evidence
            assert not api("/api/materials/search?" + urlencode({"q": "尾款"}), workspace=second)

            grounded = api("/api/memory/remember", {
                "destination": "projectNote", "content": "现行合同约定四十五天支付尾款。",
                "sourceMaterial": found[0]["citation"],
            })
            assert grounded["document"]["sourceMaterial"] == found[0]["citation"]
            assert api(f"/api/materials/{new_docx['id']}/dependents") == [grounded["document"]["relativePath"]]
            topic = api("/api/memory/wiki", {
                "title": "合同支付", "summary": "验收后的尾款期限", "sources": [grounded["document"]["relativePath"]],
            })
            index = api("/api/memory/read", {"scope": "project", "relativePath": "wiki/index.md"})
            assert topic["relativePath"] in index["content"]
            wiki_page = api("/api/memory/read", {"scope": "project", "relativePath": topic["relativePath"]})
            assert "@memory/" + grounded["document"]["relativePath"] in wiki_page["content"]
            _, consulted = prompt(first, "打开主题页 " + topic["relativePath"])
            assert "相关记忆" in consulted and "@memory/" + grounded["document"]["relativePath"] in consulted
            _, searched = prompt(first, "只调用检索工具")
            assert "45天" in searched and "30天" not in searched
            assert len(api("/api/materials/rebuild", {})) == 5
            assert api("/api/materials/search?" + urlencode({"q": "尾款"}))[0]["id"] == new_docx["id"]
            (memory_root.parent / "materials/index.sqlite").write_bytes(b"corrupt fixture")
            assert api(f"/api/materials/{pdf_record['id']}/original") == pdf
            assert len(api("/api/materials/rebuild", {})) == 5
            original = memory_root.parent / "materials/objects" / pdf_record["hash"]
            original.unlink()
            rebuilt = api("/api/materials/rebuild", {})
            assert next(row for row in rebuilt if row["id"] == pdf_record["id"])["status"] == "failed"
            restored = upload("evidence.pdf", pdf)
            assert restored["id"] == pdf_record["id"] and restored["status"] == "ready"
            original.write_bytes(b"damaged original")
            assert upload("evidence.pdf", pdf)["status"] == "ready"
            assert api(f"/api/materials/{pdf_record['id']}/original") == pdf

            api("/api/materials/retention", {"enabled": True})
            prompt(first, "运行日志样例")
            logs = api("/api/materials/search?" + urlencode({"q": "build-log-marker"}))
            assert any(hit["name"].startswith("bash-") for hit in logs), logs
            recent = api("/api/materials/search?" + urlencode({"q": "build-log-marker", "tool": "bash", "kind": "log"}))
            assert recent == logs
            future = api("/api/materials/search?" + urlencode({"q": "build-log-marker", "fromMs": 4102444800000}))
            assert not future
            prompt(first, "后台进程日志样例")
            terminal = api("/api/materials/search?" + urlencode({"q": "process-output-fixture", "tool": "process"}))
            assert any(hit["name"].startswith("process-") and "process-output-fixture" in hit["text"] for hit in terminal), terminal
            orphan = memory_root.parent / "logs/test-session/test-turn/interrupted.jsonl"
            orphan.parent.mkdir(parents=True)
            orphan.write_text('{"kind":"output","text":"interrupted-fixture"}\n', encoding="utf-8")
            assert any(item["name"] == "bash-interrupted.jsonl" for item in api("/api/materials"))
            assert '"status":"interrupted"' in orphan.read_text(encoding="utf-8")

            api("/api/features", {"computerEnabled": False, "backgroundMemoryEnabled": True})
            jobs = memory_root / ".background/jobs"
            count = len(list(jobs.glob("*.json")))
            partial = api("/api/chat", {"input": "半截回答样例"})
            assert partial["status"] != "completed"
            assert len(list(jobs.glob("*.json"))) == count
            prompt(first, "尾款约定：验收后30天。")
            pending = wait_for("/api/memory/inbox", lambda rows: len(rows) == 1)[0]
            assert pending["evidence"] == "尾款约定：验收后30天。"
            approved = api("/api/memory/inbox", {"id": pending["id"], "action": "adopt"})["relativePath"]
            prompt(first, "尾款约定：验收后45天。")
            correction = wait_for("/api/memory/inbox", lambda rows: bool(rows))[0]
            assert correction["conflict"]["path"] == approved
            api("/api/memory/inbox", {
                "id": correction["id"], "action": "adopt", "originalRevision": correction["conflict"]["revision"],
            })
            version_payload = {"scope": "project", "relativePath": approved}
            assert "45天" in api("/api/memory/read", version_payload)["content"]
            versions = api("/api/memory/versions", version_payload)["versions"]
            assert "30天" in api("/api/memory/versions", dict(version_payload, revision=versions[0]["revision"]))["content"]
            prompt(first, "尾款约定：重试样例。")
            failed = wait_for("/api/background-memory", lambda data: bool(data["failed"]))["failed"][0]
            api("/api/background-memory/retry", {"id": failed["id"]}, expected=202)
            retried = wait_for("/api/memory/inbox", lambda rows: bool(rows))[0]
            assert "重试样例" in retried["fact"]
            api("/api/memory/inbox", {"id": retried["id"], "action": "dismiss"})
            prompt(first, "尾款约定：重试样例。")
            wait_for("/api/background-memory", lambda data: not data["pending"] and data["state"] == "completed")
            assert not api("/api/memory/inbox")
            prompt(first, "尾款约定：恢复样例。")
        finally:
            process.terminate()
            process.wait(timeout=10)
        job_path, recoverable = next(
            (path, job)
            for path in jobs.glob("*.json")
            if (job := json.loads(path.read_text(encoding="utf-8")))["userText"] == "尾款约定：恢复样例。"
        )
        session_path = config / "sessions" / (recoverable["session"] + ".json")
        session_bytes = session_path.read_bytes()
        session_path.write_bytes(b"temporarily unreadable session")
        process = start()
        try:
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline:
                job = json.loads(job_path.read_text(encoding="utf-8"))
                assert job["status"] == "pending", job
                if job["error"]:
                    break
                time.sleep(0.1)
            else:
                raise AssertionError("Restart did not check the persisted background job")
            repaired = session_path.with_suffix(".repaired")
            repaired.write_bytes(session_bytes)
            os.replace(repaired, session_path)
            recovered = wait_for("/api/memory/inbox", lambda rows: bool(rows))[0]
            assert recovered["evidence"] == "尾款约定：恢复样例。"
            api("/api/memory/inbox", {"id": recovered["id"], "action": "dismiss"})
        finally:
            process.terminate()
            process.wait(timeout=10)


if __name__ == "__main__":
    run(str(Path(sys.argv[1]).resolve()))
    print("Verified memory recall, materials, real terminal logs, Wiki links, candidate review, retries, and historical revisions.")
