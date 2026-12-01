'use strict';

const $ = id => document.getElementById(id);
const api = window.courier;
const pages = {
  pair: ['기기 연결', '상대 화면의 기기 ID를 확인하고 두 기기에서 각각 승인하세요.'],
  files: ['파일 전송', '승인한 기기와 파일을 주고받습니다.'],
  sync: ['폴더 동기화', '공유할 폴더와 원본에서 변경을 확인할 주기를 정하세요.']
};
let view = 'pair', state, busy = false, refreshing = false, lastPeer, initialized = false, intervalKey, noticeTimer, lastStatusError, pendingStartup;

function navigate(next) {
  view = next;
  for (const key of Object.keys(pages)) $(key).hidden = key !== view;
  for (const button of document.querySelectorAll('nav button')) {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  [$('title').textContent, $('intro').textContent] = pages[view];
  $('pair-hint').hidden = !!state?.peer || view === 'pair';
}
for (const btn of document.querySelectorAll('nav button')) btn.onclick = () => navigate(btn.dataset.view);
$('go-pair').onclick = () => navigate('pair');

function mode() { return document.querySelector('input[name=mode]:checked').value; }
function showMode() {
  const value = mode();
  const addressNeeded = value === 'direct' || value === 'relay';
  $('address-row').hidden = !addressNeeded;
  $('address').required = addressNeeded;
  $('address-row').querySelector('label').textContent = value === 'relay' ? '릴레이 주소' : '상대 IP 주소';
  $('address').placeholder = value === 'relay' ? 'relay://host:22067/?id=…' : '192.0.2.10';
  $('mode-help').textContent = { internet: '서로 다른 네트워크에서도 기기 ID로 연결합니다. 직접 연결이 어려우면 암호화된 데이터를 공용 릴레이로 전송합니다.',
    wooseo: '등록된 맥과 상대 기기에서 이 방식을 선택하고 기기 ID를 교환하세요. 두 기기가 켜져 있는 동안 우서를 통해 전송합니다.',
    direct: '같은 네트워크나 VPN에서 도달할 수 있는 상대 IP를 입력하세요.',
    relay: '두 기기에서 운영자가 제공한 동일한 릴레이 주소를 입력하세요.' }[value];
}
for (const input of document.querySelectorAll('input[name=mode]')) input.onchange = showMode;
showMode();

function notice(message, error = false) {
  clearTimeout(noticeTimer);
  $('message').hidden = !message;
  $('message').classList.toggle('error', error);
  $('message').textContent = message;
  if (!error && message) noticeTimer = setTimeout(() => { $('message').hidden = true; }, 6500);
}

for (const value of [1, 5, 15, 30, 60]) {
  const label = document.createElement('label'), radio = document.createElement('input');
  radio.type = 'radio'; radio.name = 'minutes'; radio.value = value; radio.checked = value === 5;
  label.append(radio, document.createTextNode(value + '분'));
  $('intervals').append(label);
}

function size(bytes) {
  if (bytes < 1024) return bytes + ' B';
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let index = 0, amount = bytes / 1024;
  while (amount >= 1024 && index < units.length - 1) { index++; amount /= 1024; }
  return amount.toFixed(amount >= 10 ? 0 : 1) + ' ' + units[index];
}

function render() {
  const peer = state?.peer;
  const id = peer?.id || '';
  $('local-id').textContent = state.id;
  $('local-ip').textContent = state.addresses.length ? state.addresses.join('  ·  ') : '네트워크에 연결해 주세요.';
  const connectedLabel = peer?.mode === 'wooseo' ? '우서 경유 연결됨' : peer?.viaRelay ? '릴레이 연결됨' : '직접 연결됨';
  $('conn').textContent = peer?.connected ? connectedLabel : state.listenError ? '연결 경로 확인 필요' : peer ? '상대 승인·연결 대기' : '연결할 기기 없음';
  $('conn-detail').textContent = peer?.mode === 'wooseo' ? '우서 HTTPS' : peer?.mode === 'internet' ? '인터넷 자동' : peer?.mode === 'relay' ? '지정 릴레이' : peer?.address || 'TCP ' + state.port;
  document.body.classList.toggle('connected', !!peer?.connected);
  $('pair-submit').textContent = peer ? '연결 정보 저장' : '이 기기에서 승인';
  $('peer-id').readOnly = !!peer;
  if (lastPeer !== id) {
    $('peer-id').value = id;
    document.querySelector('input[name=mode][value="' + (peer?.mode || 'internet') + '"]').checked = true;
    $('address').value = peer && peer.mode !== 'internet' ? peer.address : '';
    showMode();
    lastPeer = id;
  }
  $('unpair').hidden = !peer;
  $('relay-help').hidden = !state.relayAddress || peer?.mode !== 'internet' || peer.connected;
  $('receive-root').textContent = state.receiveRoot;
  $('startup-panel').hidden = state.windowsStartup == null;
  $('startup').checked = pendingStartup ?? !!state.windowsStartup;
  $('startup').disabled = busy;
  $('startup-help').textContent = state.startupError || '최소화 상태로 열고 기존 연결과 폴더 동기화를 이어갑니다.';
  for (const button of document.querySelectorAll('main button:not(#go-pair)')) button.disabled = busy;
  for (const key of ['send', 'inbox-open', 'publish']) $(key).disabled = busy || !peer;
  $('pair-hint').hidden = !!peer || view === 'pair';
  const delivery = peer?.outgoing;
  let status = '보낸 파일 없음';
  if (delivery?.items) {
    if (!delivery.valid) status = '연결 대기 · ' + size(delivery.bytes);
    else if (delivery.need) status = Math.floor(delivery.percent) + '% · 전체 ' + size(delivery.bytes);
    else status = '수신 완료 · ' + size(delivery.bytes);
  }
  $('delivery').textContent = status;
  $('progress').value = delivery?.valid && delivery.items ? delivery.percent : 0;
  $('inbox-label').textContent = peer?.inboxPath || '연결 후 저장 폴더가 표시됩니다.';
  $('inbox-count').textContent = peer ? '저장된 파일 ' + peer.inbox.files + '개' + (peer.inbox.needed ? ' · 수신 대기 ' + peer.inbox.needed + '개' : '') + (peer.inbox.errors ? ' · 파일 오류 있음' : '') : '';
  const pub = peer?.publish, pull = peer?.pull;
  $('publish-path').textContent = pub?.path || '원본 폴더에서 변경된 파일을 주기적으로 찾아 보냅니다.';
  $('publish').textContent = pub ? '주기 저장' : '원본 폴더 선택';
  $('stop-publish').hidden = !pub;
  const interval = id + '/' + (pub?.minutes || 5);
  if (intervalKey !== interval) {
    document.querySelector('input[name=minutes][value="' + (pub?.minutes || 5) + '"]').checked = true;
    intervalKey = interval;
  }
  $('pull-label').textContent = pull ? pull.name + ' · 저장된 파일 ' + pull.files + '개' +
    (pull.needed ? ' · 수신 대기 ' + pull.needed + '개' : '') + (pull.errors ? ' · 파일 오류 있음' : '') + '\n' + pull.path :
    peer?.offers.length ? '받을 폴더를 승인하면 전용 폴더에 저장됩니다.' : '상대 기기에서 원본 폴더를 공유하면 여기에 표시됩니다.';
  $('pull-actions').hidden = !pull;
  const offers = !pull ? peer?.offers || [] : [];
  const signature = JSON.stringify(offers);
  if ($('offers').dataset.signature !== signature) {
    $('offers').dataset.signature = signature;
    $('offers').replaceChildren();
    for (const offer of offers) {
      const button = document.createElement('button');
      button.className = 'secondary';
      button.textContent = offer.name + ' 받기';
      button.onclick = () => act(() => api.accept(offer.id), '폴더 수신을 시작했습니다.');
      $('offers').append(button);
    }
  }
}

async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const result = await api.status();
    if (result.error) throw new Error(result.error);
    state = result.value;
    if (lastStatusError && $('message').textContent === lastStatusError) notice('');
    lastStatusError = '';
    if (!initialized) { initialized = true; navigate(state.peer ? 'files' : 'pair'); }
    render();
    if (state.listenError && !state.peer?.connected) notice('연결 경로를 준비하고 있습니다. 계속 대기하면 선택한 IP 또는 릴레이에 접속할 수 있는지 확인해 주세요.', true);
  } catch (err) {
    $('conn').textContent = '엔진 연결 확인 필요';
    lastStatusError = err.message;
    notice(err.message, true);
  } finally { refreshing = false; }
}

async function act(action, message) {
  if (busy) return;
  busy = true;
  if (state) render();
  try {
    const result = await action();
    if (result.error) throw new Error(result.error);
    if (result.value !== null && message) notice(typeof message === 'function' ? message(result.value) : message);
  } catch (err) { notice(err.message, true); }
  finally {
    busy = false;
    if (state) render();
    await refresh();
  }
}

$('pair-form').onsubmit = event => {
  event.preventDefault();
  act(() => api.pair($('peer-id').value, $('address').value, mode()), '이 기기에 등록했습니다. 상대 화면에서도 이 기기를 승인해 주세요.');
};
$('copy').onclick = () => act(() => api.copyID(), '기기 ID를 복사했습니다.');
$('invite').onclick = () => {
  notice('인터넷 초대에 사용할 릴레이를 확인하고 있습니다.');
  act(() => api.copyInvitation(), address => {
    document.querySelector('input[name=mode][value=relay]').checked = true;
    $('address').value = address; showMode();
    return '초대를 복사했습니다. 상대에게 전달하고 상대 기기 ID를 받아 승인하세요.';
  });
};
$('peer-id').oninput = () => {
  const match = $('peer-id').value.trim().match(/^CP1\|([A-Z2-7-]{63})\|(relay:\/\/[^\s|]+)$/);
  if (!match) return;
  document.querySelector('input[name=mode][value=relay]').checked = true;
  $('peer-id').value = match[1]; $('address').value = match[2]; showMode();
  notice('초대의 기기 ID와 릴레이를 입력했습니다. 상대의 ID를 확인한 뒤 승인하세요.');
};
$('copy-relay').onclick = () => act(() => api.copyRelay(), '양쪽에서 지정할 릴레이 주소를 복사했습니다.');
$('choose-storage').onclick = () => act(() => api.chooseStorage());
$('startup').onchange = () => {
  const enabled = $('startup').checked;
  pendingStartup = enabled;
  act(() => api.setStartup(enabled), enabled ? 'Windows 자동 시작을 켰습니다.' : 'Windows 자동 시작을 껐습니다.').finally(() => {
    pendingStartup = undefined;
    if (state) render();
  });
};
$('unpair').onclick = () => act(() => api.unpair());
$('send').onclick = () => act(() => api.send(), result => '파일 ' + result.count + '개를 전송 목록에 추가했습니다.');
$('inbox-open').onclick = () => act(() => api.openFolder('inbox'));
$('publish').onclick = () => act(() => api.publish(Number(document.querySelector('input[name=minutes]:checked').value)));
$('stop-publish').onclick = () => act(() => api.stopFolder('publish'), '원본 폴더 공유를 중지했습니다.');
$('stop-pull').onclick = () => act(() => api.stopFolder('pull'), '폴더 수신을 중지했습니다.');
$('pull-open').onclick = () => act(() => api.openFolder('pull'));
refresh();
setInterval(refresh, 2200);
