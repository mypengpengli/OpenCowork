import json, os, socket, subprocess, tempfile, time, threading, http.server, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

# Hold a model response until the UI has switched sessions or added instructions.
release_reads = threading.Event()
release_gateway = threading.Event()
requests_seen = {'gateway drop':0, 'gateway down':0, 'drop this turn':0, 'after write':0}

class Model(http.server.BaseHTTPRequestHandler):
    def log_message(self, *_): pass
    def do_POST(self):
        try:
            self.stream()
        except (BrokenPipeError,ConnectionResetError,ConnectionAbortedError):
            # The stop button terminates the worker and its local model socket.
            pass
    def stream(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        if not body.get('stream'):
            self.send_response(200); self.end_headers()
            self.wfile.write(json.dumps({'choices':[{'message':{'content':'summary'},'finish_reason':'stop'}]}).encode()); return
        last = next((str(m['content']) for m in reversed(body['messages']) if m['role']=='user'), '')
        for name in ('gateway drop', 'gateway down', 'drop this turn'):
            if name in last:
                requests_seen[name] += 1
                if name.startswith('gateway'):
                    release_gateway.wait(20)
                    if name == 'gateway down' or requests_seen[name] <= 2:
                        return  # accepted request but no HTTP response
        if 'review fixture lines' in last and sum(m['role']=='tool' for m in body['messages']) == 1:
            requests_seen['after write'] += 1
            if requests_seen['after write'] == 1:
                return
        self.send_response(200); self.send_header('Content-Type','text/event-stream'); self.end_headers()
        def emit(delta, reason=None):
            self.wfile.write(('data: '+json.dumps({'choices':[{'index':0,'delta':delta,'finish_reason':reason}]})+'\n\n').encode()); self.wfile.flush()
        if any('You are organizing durable project memory.' in str(m.get('content')) for m in body['messages'] if m['role'] == 'system'):
            emit({'content':'{}'}); emit({},'stop')
            self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush(); return
        if 'drop this turn' in last:
            emit({'content':'Partial result kept.'})
            time.sleep(.15)
            return
        if 'review fixture lines' in last:
            seen = sum(m['role']=='tool' for m in body['messages'])
            steps = [{'title':'Write evidence','status':'completed','check':'File exists','evidence':'Wrote summary.txt'}]
            tools = [('write_file',{'path':'summary.txt','content':'first\nsecond\n'}),
                     ('edit_file',{'path':'summary.txt','old_string':'first','new_string':'changed'}),
                     ('UpdatePlan',{'goal':'Review fixture','steps':steps})]
            if seen < len(tools):
                name, data = tools[seen]
                emit({'tool_calls':[{'index':0,'id':'check-'+str(seen),'function':{'name':name,'arguments':json.dumps(data)}}]})
                emit({},'tool_calls')
            else:
                emit({'content':'Fixture review complete.'})
                emit({},'stop')
            self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush(); return
        if 'batch read' in last:
            if not any(m['role']=='tool' for m in body['messages']):
                release_reads.wait(45)
                for i in range(12):
                    emit({'tool_calls':[{'index':i,'id':f'read-{i}','function':{
                        'name':'read_file','arguments':json.dumps({'path':f'file-{i+1}.txt'})}}]})
                emit({},'tool_calls')
                self.wfile.write(b'data: {"choices":[],"usage":{"prompt_tokens":700,"completion_tokens":50}}\n\n')
            else:
                emit({'content':'Batch finished.'})
                self.wfile.write(b'data: {"choices":[],"usage":{"prompt_tokens":800,"completion_tokens":10}}\n\n')
                emit({},'stop')
            self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush(); return
        if 'UI next' in last:
            emit({'content':'Independent response.'})
            emit({},'stop')
            self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush(); return
        if any('UI created task' in str(m.get('content')) for m in body['messages']):
            if not any(m['role']=='tool' for m in body['messages']):
                time.sleep(3)
                emit({'tool_calls':[{'index':0,'id':'ui-read','function':{'name':'read_file','arguments':'{"path":"ui.txt"}'}}]})
                emit({},'tool_calls')
            else:
                emit({'content':'Manual task result verified.'});emit({},'stop')
            self.wfile.write(b'data: [DONE]\n\n');self.wfile.flush();return
        emit({'reasoning_content':'Inspecting the saved constraints. '})
        time.sleep(1)
        emit({'reasoning_content':'<img src=x onerror=alert(1)> Keep this as plain text.'})
        time.sleep(1)
        emit({'content':'Verified **streaming** output'})
        time.sleep(1)
        emit({'content':' arrives without rebuilding earlier messages.'})
        time.sleep(1)
        emit({},'stop'); self.wfile.write(b'data: [DONE]\n\n'); self.wfile.flush()

server = http.server.ThreadingHTTPServer(('127.0.0.1',0),Model)
threading.Thread(target=server.serve_forever,daemon=True).start()
with tempfile.TemporaryDirectory(prefix='oc-upgrades-ui-') as work:
    root=Path(work); project=root/'project'; config=root/'config'
    (project/'.opencowork').mkdir(parents=True); config.mkdir()
    for i in range(1,12):
        (project/f'file-{i}.txt').write_text(f'Evidence {i}',encoding='utf-8')
    (project/'ui.txt').write_text('UI evidence',encoding='utf-8')
    (project/'.opencowork/settings.json').write_text(json.dumps({'model':'ui-fixture','provider':{'name':'UI fixture','apiKeyEnv':'UI_FIXTURE_KEY','baseUrl':f'http://127.0.0.1:{server.server_port}/v1','maxRetries':2},'permissionMode':'read-only','teamMemorySync':{'enabled':False}}))
    with socket.socket() as sock: sock.bind(('127.0.0.1',0)); port=sock.getsockname()[1]
    env={k:v for k,v in os.environ.items() if not k.startswith('OPENCOWORK_')}
    env.update(OPENCOWORK_CONFIG_HOME=str(config),OPENCOWORK_SHELL_PORT=str(port),UI_FIXTURE_KEY='fixture-only',NO_PROXY='localhost,127.0.0.1')
    park = root/'park'
    park.mkdir()
    env['OPENCOWORK_DESKTOP_PARK_DIR']=str(park)
    host=subprocess.Popen([os.environ.get('OC_UI_EXE',str(Path(os.environ['LOCALAPPDATA'])/'OpenClaw/target/debug/opencowork-shell.exe'))],cwd=project,env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,creationflags=0x08000000)
    try:
        for _ in range(200):
            try: urllib.request.urlopen(f'http://127.0.0.1:{port}/api/health'); break
            except OSError: time.sleep(.05)
        with sync_playwright() as p:
            browser=p.chromium.launch(channel='msedge',headless=True)
            page=browser.new_page(viewport={'width':1440,'height':1000}, locale='zh-CN')
            errors=[]
            def page_error(error):
                errors.append(str(error))
                print(f'Page error: {error}', flush=True)
            page.on('pageerror', page_error)
            page.goto(f'http://127.0.0.1:{port}/'); page.wait_for_selector('#composer-input')
            page.locator('#composer-input').fill('Verify the response display')
            page.locator('#composer-form').evaluate('(form)=>form.requestSubmit()')
            reasoning=page.locator('.message-reasoning').last
            expect(reasoning.locator('summary')).to_be_visible(timeout=15000)
            reasoning.locator('summary').click()
            expect(reasoning.locator('.message-reasoning-text')).to_contain_text('Inspecting')
            page.evaluate("window.savedReasoning = document.querySelector('.message-reasoning')")
            expect(reasoning.locator('.message-reasoning-text')).to_contain_text('<img src=x',timeout=5000)
            assert page.evaluate("savedReasoning === document.querySelector('.message-reasoning')")
            assert page.locator('.message-reasoning img').count()==0
            expect(page.locator('#message-list')).to_contain_text('Verified',timeout=5000)
            page.evaluate("window.savedUser = document.querySelector('[data-message-index=\"0\"]'); window.savedReasoning = document.querySelector('.message-reasoning')")
            expect(page.locator('#message-list')).to_contain_text('without rebuilding',timeout=5000)
            assert page.evaluate("savedUser === document.querySelector('[data-message-index=\"0\"]') && savedReasoning === document.querySelector('.message-reasoning')")
            assert reasoning.get_attribute('open') is not None
            page.wait_for_timeout(1500)
            overview = page.locator('#session-overview-launch-button')
            summary = page.locator('#session-overview-drawer')
            stage = page.locator('.chat-stage')
            expect(summary).to_be_hidden()
            expect(overview).to_have_attribute('aria-expanded', 'false')
            chat_area = stage.bounding_box()
            assert chat_area['y'] < 85, chat_area
            overview.click()
            expect(summary).to_be_visible()
            expect(overview).to_have_attribute('aria-expanded', 'true')
            assert stage.bounding_box() == chat_area
            page.keyboard.press('Escape')
            expect(summary).to_be_hidden()
            expect(overview).to_be_focused()
            page.screenshot(path=str(Path(os.environ['TEMP'])/'oc-upgrades-chat.png'),full_page=True)
            user_message = page.locator('.message-card--user').first
            user_message.hover()
            user_message.get_by_role('button', name='记住', exact=True).click()
            expect(page.locator('#memory-remember-content')).to_have_value('Verify the response display')
            page.locator('#memory-remember-content').fill('项目验收后四十五天支付尾款。')
            page.locator('#memory-remember-form').evaluate('(form)=>form.requestSubmit()')
            expect(page.locator('#memory-remember-status')).to_contain_text('按需召回')
            expect(page.locator('#memory-editor-title')).to_contain_text('四十五天')
            preview = page.locator('#memory-document-preview')
            expect(preview).to_contain_text('项目验收后四十五天支付尾款。')
            expect(page.locator('#memory-content')).to_be_hidden()
            page.locator('#memory-edit-button').click()
            expect(page.locator('#memory-content')).to_be_focused()
            page.locator('#memory-reload-button').click()
            expect(preview).to_be_visible()
            page.locator('#memory-source-button').click()
            expect(page.locator('#message-list')).to_contain_text('Verify the response display')
            page.locator('#composer-input').fill('/remember --pin Windows 发版只放一个安装文件。')
            page.locator('#composer-form').evaluate('(form)=>form.requestSubmit()')
            expect(page.locator('#block-viewer-content')).to_contain_text('MEMORY.md')
            page.locator('#block-viewer-close-button').click()
            library = page.locator('#memory-library')
            library.get_by_role('tab', name='资料').click()
            materials = page.locator('#memory-tab-materials')
            materials.locator('input[type=file]').set_input_files({
                'name': 'fixture.log', 'mimeType': 'text/plain',
                'buffer': '编译完成\n拒绝访问 os error 5\n'.encode('utf-8'),
            })
            materials.get_by_role('button', name='导入原件', exact=True).click()
            expect(materials.get_by_text('fixture.log', exact=True)).to_be_visible()
            materials.get_by_placeholder('搜索资料正文，例如 尾款 或 error 5').fill('拒绝访问')
            materials.get_by_role('button', name='搜索', exact=True).click()
            materials.get_by_role('button', name='查看出处', exact=True).click()
            expect(page.locator('#block-viewer-content')).to_contain_text('os error 5')
            expect(page.locator('#block-viewer-action-button')).to_have_text('打开原件')
            page.locator('#block-viewer-close-button').click()
            material_id = next(m['id'] for m in page.request.get(f'http://127.0.0.1:{port}/api/materials').json() if m['name'] == 'fixture.log')
            page.locator('#nav-chat-button').click()
            page.locator('#composer-input').fill('刚才那份日志里报了什么错？')
            with page.expect_response(lambda r: r.url.endswith('/api/chat') and r.request.method == 'POST') as turn:
                page.locator('#composer-form').evaluate('(form)=>form.requestSubmit()')
            assert turn.value.request.post_data_json['openedMaterialId'] == material_id
            expect(page.locator('#composer-permission')).to_be_enabled(timeout=15000)
            expect(page.locator('.sidebar-destinations [data-view="memory"], .sidebar #background-button')).to_have_count(0)
            page.locator('#nav-settings-button').click()
            page.locator('[data-settings-tab="memory"]').click()
            page.locator('#open-memory-library').click()
            library.get_by_role('tab', name='Wiki').click()
            wiki = page.locator('#memory-tab-wiki')
            wiki.get_by_placeholder('主题名称，例如 Windows 发布').fill('测试项目发布')
            wiki.get_by_placeholder('一句主题说明').fill('发布摘要和来源')
            wiki.get_by_role('listbox').select_option(label='项目验收后四十五天支付尾款。')
            wiki.get_by_role('button', name='创建主题').click()
            viewer = page.locator('#block-viewer-content')
            expect(viewer.get_by_text('发布摘要和来源')).to_be_visible()
            viewer.get_by_role('button', name='项目验收后四十五天支付尾款。').click()
            expect(viewer).to_contain_text('项目验收后四十五天支付尾款。')
            page.locator('#block-viewer-close-button').click()
            library.get_by_role('tab', name='笔记').click()
            expect(page.locator('#memory-remember-form')).to_be_hidden()
            page.locator('#memory-add-button').click()
            expect(page.locator('#memory-remember-content')).to_be_focused()
            page.keyboard.press('Escape')
            expect(page.locator('#memory-add-button')).to_be_focused()
            page.screenshot(path=str(Path(os.environ['TEMP'])/'opencowork-memory-preview.png'))
            page.locator('#nav-settings-button').click()
            page.locator('[data-settings-tab="memory"]').click()
            policy = page.locator('#setting-policy')
            expect(policy).to_have_value('"autonomous"')
            policy.select_option(label='保守')
            expect(page.locator('#settings-save-feedback')).to_have_text('已保存')
            expect(policy).to_have_value('"conservative"')
            organization = page.locator('#memory-organization-options')
            auto_organize = page.locator('#setting-dreaming-enabled')
            daily_schedule = page.locator('#setting-dreaming-daily')
            daily_time = page.locator('#setting-dreaming-dailyTime')
            template = page.locator('#setting-dreaming-template')
            expect(auto_organize).to_be_checked()
            organization.locator('summary').click()
            expect(template).to_be_visible()
            expect(page.locator('#setting-dreaming-timezone')).to_have_count(0)
            daily_time.fill('02:40')
            daily_time.press('Tab')
            expect(page.locator('#settings-save-feedback')).to_have_text('已保存')
            daily_schedule.uncheck()
            expect(page.locator('#setting-dreaming-dailyTime')).to_be_hidden()
            expect(page.locator('#setting-dreaming-idleMinutes')).to_be_visible()
            expect(page.locator('#settings-save-feedback')).to_have_text('已保存')
            auto_organize.uncheck()
            expect(organization).to_be_hidden()
            expect(page.locator('#open-memory-goals')).to_be_hidden()
            expect(page.locator('#settings-save-feedback')).to_have_text('已保存')
            expect(page.locator('#setting-guidedPrompt')).to_have_count(0)
            page.locator('#settings-search').fill('每天几点整理')
            expect(page.locator('#settings-search-results button')).to_have_count(0)
            expect(page.locator('#sidebar')).to_be_hidden()
            page.locator('#settings-back-button').click()
            expect(page.locator('#memory-view')).to_be_visible()
            library.get_by_role('tab', name='整理记录').click()
            dreams = page.locator('#memory-tab-dreams')
            dreams.get_by_role('button', name='立即整理', exact=True).click()
            expect(dreams.get_by_text('已完成', exact=False)).to_be_visible(timeout=20000)
            page.locator('#nav-settings-button').click()
            expect(auto_organize).not_to_be_checked()
            auto_organize.check()
            expect(organization).to_be_visible()
            expect(template).to_be_hidden()
            expect(daily_schedule).not_to_be_checked()
            daily_schedule.check()
            expect(daily_time).to_have_value('02:40')
            assert 'timezone' not in page.request.get(f'http://127.0.0.1:{port}/api/memory/preferences').json()['dreaming']
            expect(page.locator('#settings-save-feedback')).to_have_text('已保存')
            page.locator('#settings-search').fill('并发子智能体')
            page.locator('#settings-search-results').get_by_role('button').click()
            expect(page.locator('#subagent-concurrency')).to_have_value('6')
            with page.expect_response(lambda r: r.url.endswith('/api/subagents') and r.request.method == 'POST') as saved:
                page.locator('#subagent-concurrency').fill('8')
                page.locator('#subagent-concurrency').press('Tab')
            assert saved.value.ok, saved.value.text()
            expect(page.locator('#settings-save-feedback')).to_have_text('已保存')
            page.reload(); page.locator('#nav-settings-button').click(); page.locator('[data-settings-tab="permission"]').click()
            page.locator('#permission-preferences summary').click()
            expect(page.locator('#subagent-concurrency')).to_have_value('8')
            page.locator('[data-settings-tab="environment"]').click()
            page.locator('#settings-language').select_option('en')
            page.locator('[data-settings-tab="permission"]').click()
            expect(page.get_by_text('Concurrent subagents',exact=True)).to_be_visible()
            page.screenshot(path=str(Path(os.environ['TEMP'])/'oc-upgrades-settings.png'),full_page=True)
            page.set_viewport_size({'width': 650, 'height': 750})
            expect(page.locator('#settings-back-button')).to_be_visible()
            expect(page.locator('#settings-section-title')).to_have_text('Permissions & execution')
            assert page.evaluate('document.documentElement.scrollWidth <= window.innerWidth')
            assert page.locator('.settings-pages').evaluate('(panel) => panel.scrollWidth <= panel.clientWidth')
            page.screenshot(path=str(Path(os.environ['TEMP'])/'opencowork-settings-compact.png'))
            page.set_viewport_size({'width': 1440, 'height': 1000})
            page.locator('[data-settings-tab="provider"]').click()
            page.screenshot(path=str(Path(os.environ['TEMP'])/'opencowork-model-settings.png'))
            page.locator('#settings-provider-panel').get_by_role('button',name='Edit',exact=True).click()
            page.locator('#provider-form details summary').click()
            expect(page.locator('#provider-streaming')).to_be_checked()
            page.locator('#provider-context-window').fill('32000')
            page.locator('#provider-output-limit').fill('1024')
            page.locator('#provider-images').select_option('false')
            page.locator('#provider-reasoning-replay').check()
            page.locator('#provider-form').evaluate('(form)=>form.requestSubmit()')
            expect(page.locator('#drawer-status')).to_have_text('Provider profile saved.')
            page.reload(); page.locator('#nav-settings-button').click(); page.locator('[data-settings-tab="provider"]').click()
            page.locator('#settings-provider-panel').get_by_role('button',name='Edit',exact=True).click()
            expect(page.locator('#provider-context-window')).to_have_value('32000')
            expect(page.locator('#provider-output-limit')).to_have_value('1024')
            expect(page.locator('#provider-images')).to_have_value('false')
            expect(page.locator('#provider-reasoning-replay')).to_be_checked()
            page.locator('#close-drawer-button').click()
            page.locator('#settings-back-button').click()
            expect(page.locator('#chat-view')).to_be_visible()
            page.locator('#composer-add').click()
            page.get_by_role('button',name='Subagent tasks',exact=True).click()
            expect(page.get_by_text('No child tasks',exact=True)).to_be_visible()
            page.locator('#subagent-task-name').fill('ui-task')
            page.locator('#subagent-task-prompt').fill('UI created task: read ui.txt and report evidence.')
            page.get_by_role('button',name='Create child task',exact=True).click()
            item=page.locator('details[data-id]').filter(has=page.locator('summary',has_text='ui-task')).first
            expect(item.locator('summary')).to_be_visible(timeout=15000)
            item.locator('summary').click()
            if item.get_by_role('button',name='Send instructions',exact=True).count():
                item.locator('textarea').fill('Preserve the UI evidence in the final result.')
                item.get_by_role('button',name='Send instructions',exact=True).click()
            expect(item).to_contain_text('Manual task result verified.',timeout=20000)
            expect(item).to_contain_text('Completed tool: read_file')
            no_key_page = browser.new_page(viewport={'width':1258,'height':955}, locale='zh-CN')
            no_key_page.on('pageerror', page_error)
            def remove_provider_keys(route):
                if route.request.method != 'GET':
                    return route.continue_()
                result = route.fetch()
                data = result.json()
                for profile in data['providerProfiles']:
                    profile['hasApiKey'] = False
                route.fulfill(response=result, json=data)
            no_key_page.route('**/api/bootstrap', remove_provider_keys)
            with no_key_page.expect_response(lambda r: r.url.endswith('/api/bootstrap')):
                no_key_page.goto(f'http://127.0.0.1:{port}/')
            expect(no_key_page.locator('#session-overview-launch-button')).to_be_enabled()
            expect(no_key_page.locator('#chat-provider-onboarding')).to_have_count(0)
            dial = no_key_page.locator('#tool-dial')
            expect(dial).to_be_hidden()
            no_key_page.locator('#tool-dial-toggle').click()
            expect(dial).to_be_visible()
            no_key_page.reload()
            expect(dial).to_be_visible()
            no_key_page.locator('#tool-dial-toggle').click()
            expect(dial).to_be_hidden()
            chat_area = no_key_page.locator('.chat-stage').bounding_box()
            assert chat_area['y'] < 85 and chat_area['height'] > 500, chat_area
            no_key_page.locator('#composer-model').select_option('__configure__')
            expect(no_key_page.locator('#settings-provider-panel')).to_be_visible()
            def exercise_turns(tab):
                tab.set_viewport_size({'width':1366,'height':768})
                tab.locator('#settings-back-button').click()
                tab.locator('#tool-dial-toggle').click()
                text = tab.locator('#composer-input')
                dial = tab.locator('#dial-count')
                def send(value):
                    tab.locator('#new-session-button').click()
                    text.fill(value)
                    text.press('Enter')
                def finished():
                    expect(tab.locator('#composer-permission')).to_be_enabled(timeout=15000)
                def start_batch(label):
                    release_reads.clear()
                    send('batch read ' + label)
                    expect(tab.locator('#stop-button')).to_be_enabled()
                    expect(text).to_be_editable()
                tab.set_viewport_size({'width':980,'height':680})
                box = tab.locator('#tool-dial').bounding_box()
                assert box['x'] >= 0 and box['x'] + box['width'] <= 981 and box['height'] > 400, box
                rotor = tab.locator('.dial-wheel .dial-rotor')
                expect(rotor).to_be_visible()
                expect(tab.locator('.dial-categories .dial-sector')).to_have_count(6)
                expect(tab.locator('.dial-wheel .dial-slot')).to_have_count(20)
                def check_arc():
                    # The axle stays outside the left edge at every panel size.
                    assert rotor.evaluate('''el => {
                        const port = el.closest('.dial-face').getBoundingClientRect()
                        const wheel = el.getBoundingClientRect()
                        return getComputedStyle(el.closest('.dial-face')).overflow === 'clip' &&
                          wheel.x + wheel.width/2 < port.x && wheel.width > 3*port.width
                    }''')
                check_arc()
                tab.set_viewport_size({'width':1700,'height':612})
                check_arc()
                assert tab.locator('.dial-face').evaluate('''face =>
                    face.querySelector('#dial-in-count').getBoundingClientRect().bottom <= face.getBoundingClientRect().bottom''')
                assert tab.locator('#tool-dial').evaluate('(p) => p.scrollWidth <= p.clientWidth')
                tab.set_viewport_size({'width':1366,'height':768})
                start_batch('one')
                expect(tab.locator('#dial-elapsed')).to_be_visible()
                expect(tab.locator('#dial-elapsed')).not_to_have_text('00:00')
                expect(tab.locator('.dial-sweep')).to_have_css('animation-name', 'dial-scan')
                text.fill('batch read with notes')
                tab.locator('#steer-now').click()
                expect(text).to_have_value('')
                release_reads.set()
                finished()
                expect(tab.locator('#dial-elapsed')).to_be_hidden()
                expect(tab.locator('.dial-sweep')).to_have_css('animation-name', 'none')
                expect(dial).to_have_text('12')
                expect(tab.locator('#dial-error-count')).to_have_text('1')
                expect(tab.locator('#dial-target')).to_have_text('file-12.txt')
                sector = tab.locator('.dial-sector').first
                # Only the active slot should settle level at the reader.
                tab.wait_for_function("""() => {
                  const rotor = document.querySelector('.dial-rotor')
                  const active = rotor.querySelector('[data-active=yes] .dial-slot-face')
                  if (rotor.getAnimations().length || !active) return false
                  return Math.abs(active.getCTM().b) < .001 && active.getCTM().a > 0
                }""",timeout=3800)
                active = tab.locator('.dial-slot[data-active=yes]')
                expect(active.locator('.dial-total')).to_have_text('×12')
                expect(active.locator('.dial-log')).to_have_count(5)
                expect(active.locator('.dial-log').last).to_contain_text('file-12.txt')
                expect(tab.locator('#dial-in-count')).to_have_text('11')
                expect(tab.locator('#dial-out-count')).to_have_text('0')
                expect(sector).to_have_attribute('title', '读取\nfile-12.txt')
                check_arc()
                active.locator('.dial-plate').click()
                expect(sector).to_have_attribute('aria-pressed','true')
                sector.click()
                expect(sector).to_have_attribute('aria-pressed','false')
                sector.focus()
                sector.press('Enter')
                expect(tab.locator('#dial-filter')).to_contain_text('读取 (12)')
                tab.locator('#dial-filter').click()
                expect(sector).to_have_attribute('aria-pressed','false')
                tab.locator('#dial-issues button').first.click()
                expect(tab.locator('#block-viewer-content')).to_contain_text('file-12.txt')
                tab.locator('#block-viewer-close-button').click()
                tab.locator('#dial-motion-toggle').click()
                first = tab.locator('.conversation-main').filter(has_text='batch read one')
                first.click()
                expect(dial).to_have_text('12')
                first.hover()
                tab.locator('.conversation-item').filter(has_text='batch read one').locator('.conversation-pin').click()
                expect(tab.locator('#session-list summary').first).to_contain_text('置顶')
                send('drop this turn')
                resume = tab.locator('#message-list').get_by_role('button',name='继续任务')
                expect(resume).to_be_enabled(timeout=15000)
                assert requests_seen['drop this turn'] == 1, requests_seen
                expect(tab.locator('#message-list')).to_contain_text('Partial result kept.')
                text.fill('保留我的草稿')
                resume.click()
                assert text.input_value().startswith('保留我的草稿')
                expect(tab.locator('#background-button')).to_be_hidden()
                tab.locator('#composer-add').click()
                tab.locator('#composer-tools-menu').get_by_role('button',name='后台任务',exact=True).click()
                expect(tab.locator('#background-dialog')).to_be_visible()
                tab.locator('#background-close').click()
                for name in ('gateway drop', 'gateway down'):
                    release_gateway.clear()
                    send('UI next ' + name)
                    expect(tab.locator('#stop-button')).to_be_enabled()
                    tab.locator('#new-session-button').click()
                    text.fill('B draft')
                    expect(tab.locator('#background-button')).to_be_visible()
                    release_gateway.set()
                    toast = tab.locator('#turn-toast')
                    expect(toast).to_contain_text(name, timeout=15000)
                    assert requests_seen[name] == 3, requests_seen
                    expect(text).to_have_value('B draft')
                    expect(tab.locator('#message-list')).not_to_contain_text(name)
                    toast.click()
                    if name == 'gateway drop':
                        expect(tab.locator('#message-list')).to_contain_text('Independent response.')
                    else:
                        expect(tab.locator('#message-list')).to_contain_text('已尝试 3 次')
                        expect(resume).to_be_enabled()
                    expect(tab.locator('#background-button')).to_be_hidden()
                print('PASS: background gateway retry, exhaustion, new drafts and no partial replay')
                start_batch('background')
                expect(tab.locator('.dial-sweep')).to_have_css('animation-name', 'none')
                assert rotor.evaluate('(el) => el.getAnimations().length') == 0
                text.fill('conversation A draft')
                send('UI next B')
                expect(tab.locator('#message-list')).to_contain_text('Independent response.')
                release_reads.set()
                expect(tab.locator('#turn-toast')).to_be_visible(timeout=15000)
                expect(tab.locator('#message-list')).not_to_contain_text('batch read background')
                expect(dial).to_have_text('00')
                tab.locator('.conversation-main').filter(has_text='batch read background').click()
                expect(text).to_have_value('conversation A draft')
                expect(dial).to_have_text('12')
                expect(tab.locator('#message-list')).not_to_contain_text('UI next B')
                start_batch('queue')
                text.fill('UI next queued')
                tab.locator('#queue-next').click()
                expect(text).to_have_value('')
                tab.locator('#nav-history-button').click()
                release_reads.set()
                finished()
                expect(tab.locator('#history-view')).to_be_visible()
                tab.locator('#nav-chat-button').click()
                expect(tab.locator('#message-list')).to_contain_text('UI next queued')
                expect(dial).to_have_text('00')
                start_batch('reload')
                text.fill('Draft after browser reload')
                with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/desktop-session') as check:
                    started=json.load(check)
                assert started['running']==1
                marker=park/(str(port)+'.'+started['id']+'.park')
                marker.touch()
                tab.goto('about:blank')
                tab.wait_for_timeout(4100)
                assert marker.exists() and host.poll() is None
                marker.unlink()
                tab.goto(f'http://127.0.0.1:{port}/')
                tab.locator('#background-button').click()
                tab.locator('.bg-row[data-status=running] .bg-open').click()
                expect(tab.locator('#message-list')).to_contain_text('batch read reload')
                tab.reload()
                expect(tab.locator('#message-list')).to_contain_text('batch read reload')
                expect(text).to_have_value('Draft after browser reload')
                expect(tab.locator('#stop-button')).to_be_enabled()
                expect(tab.locator('#background-count')).to_have_text('1')
                second=root/'second'
                second.mkdir()
                tab.locator('#session-context-button').click()
                tab.locator('#session-switch-workspace').click()
                tab.locator('#workspace-browse').click()
                expect(tab.locator('#workspace-directory-open')).to_be_enabled()
                tab.locator('#workspace-directory-path').fill(str(second))
                tab.locator('#workspace-directory-load').click()
                expect(tab.locator('#workspace-directory-open')).to_be_enabled()
                tab.locator('#workspace-directory-open').click()
                expect(tab.locator('#workspace-picker-button')).to_contain_text('second')
                tab.locator('#background-button').click()
                expect(tab.locator('.bg-row[data-status=running]')).to_contain_text('batch read reload')
                tab.locator('.bg-row[data-status=running] .bg-open').click()
                expect(tab.locator('#message-list')).to_contain_text('batch read reload')
                expect(text).to_have_value('Draft after browser reload')
                release_reads.set()
                expect(tab.locator('#message-list')).to_contain_text('Batch finished.',timeout=15000)
                expect(dial).to_have_text('12')
                expect(tab.locator('#dial-usage')).to_contain_text('1,560')
                expect(tab.locator('#dial-rate')).not_to_contain_text('—')
                tab.locator('#new-session-button').click()
                tab.locator('#composer-permission').select_option('workspace-write')
                text.fill('review fixture lines')
                text.press('Enter')
                expect(tab.locator('#message-list')).to_contain_text('Fixture review complete.',timeout=12000)
                assert requests_seen['after write'] == 2, requests_seen
                expect(tab.locator('#dial-out-count')).to_have_text('2')
                expect(tab.locator('#dial-in-count')).to_have_text('0')
                expect(tab.locator('.dial-slot[data-active=yes] .dial-tool')).to_have_text('任务计划')
                expect(tab.locator('.dial-slot[data-used=yes]')).to_have_count(3)
                expect(tab.locator('.dial-diff')).to_have_text('+3−1')
                assert (project/'summary.txt').read_text(encoding='utf-8')=='changed\nsecond\n'
                tab.locator('#dial-plan summary').click()
                tab.locator('.dial-step').first.click()
                expect(tab.locator('.execution-process[open] .message-row.is-search-match')).to_be_visible()
                print('PASS: line changes across write and edit, plan to execution link')
                start_batch('stop')
                tab.locator('#new-session-button').click()
                tab.locator('#background-button').click()
                tab.locator('.bg-row').filter(has_text='batch read stop').locator('.bg-stop').click()
                expect(tab.locator('.bg-row[data-status=cancelled]')).to_contain_text('batch read stop',timeout=15000)
                tab.locator('#background-close').click()
                print('PASS: reload, background snapshot, switch projects, rejoin, metrics and stop')
            exercise_turns(no_key_page)
            print('PASS: real file reads, live dial, pinning, drafts, steering, queue and background turns')
            assert not errors, errors
            browser.close()
            with urllib.request.urlopen(f'http://127.0.0.1:{port}/api/desktop-session') as response:
                identity=json.load(response)
            assert not identity['running'], identity
            marker=park/(str(port)+'.'+identity['id']+'.park')
            marker.touch()
            assert host.wait(12) == 0 and not marker.exists()
            print('PASS: parked shell exits when idle')
        print('PASS: compact chat layout, overview overlay, provider setup route, streaming and conditional memory settings')
    finally:
        release_gateway.set()
        release_reads.set()
        if host.poll() is None: host.terminate()
        host.wait(10); server.shutdown()
