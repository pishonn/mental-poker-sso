const chainId = '0x66eee';
const arbitrumSepolia = {
  chainId,
  chainName: 'Arbitrum Sepolia',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: ['https://sepolia-rollup.arbitrum.io/rpc'],
  blockExplorerUrls: ['https://sepolia.arbiscan.io/'],
};
const planHash = document.querySelector('meta[name=deployment-plan-sha256]')?.content;
const storageKey = `mental-poker:${planHash}`;
const hashPattern = /^0x[0-9a-f]{64}$/i;
const byId = (id) => document.getElementById(id);
const connect = byId('connect');
const networkButton = byId('network');
const refresh = byId('refresh');
const approve = byId('approve');
const download = byId('download');
const wallet = byId('wallet');
const status = byId('status');
const stageDetails = byId('stage');
const receipts = byId('receipts');
const explorer = 'https://sepolia.arbiscan.io/tx/';
const sameHex = (left, right) => left?.toLowerCase() === right.toLowerCase();
const shortAddress = (address) => `${address.slice(0, 6)}…${address.slice(-6)}`;
const keyedRoles = {
  shuffleVerifier: '등록 키 셔플 검증기',
  'library:src/PokerShuffleChain.sol:PokerShuffleChain': '셔플 라이브러리',
};
const sessionRoles = { 'library:src/PokerShowdownLock.sol:PokerShowdownLock': '쇼다운 검증 라이브러리', sessionRelay: '중계 계약', table: '포커 테이블' };
const roleLabels = { ...keyedRoles, ...sessionRoles };
const label = (stage) => roleLabels[stage.role];
const hex = (integer) => `0x${BigInt(integer).toString(16)}`;
let inProgress = false;
let provider;
let plan;

function requireState(condition, message) {
  if (!condition) throw new Error(message);
}

async function loadPlan() {
  const encodedPlan = byId('deployment-plan')?.textContent;
  requireState(encodedPlan, '배포 화면을 새로고침해 최신 배포 계획을 불러와 주세요.');
  const planBytes = Uint8Array.from(atob(encodedPlan), (byte) => byte.charCodeAt(0));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', planBytes));
  const actualHash = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
  requireState(actualHash === planHash, '배포 계획의 해시가 달라 연결을 중단했습니다.');
  return JSON.parse(new TextDecoder().decode(planBytes));
}

function rpc(method, ...params) {
  return provider.request({ method, params });
}

async function readChain(method, ...params) {
  const response = await fetch(arbitrumSepolia.rpcUrls[0], {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(12000),
  });
  requireState(response.ok, `Arbitrum Sepolia 조회 실패 (HTTP ${response.status})`);
  const result = await response.json();
  requireState(!result.error && Object.hasOwn(result, 'result'),
    `Arbitrum Sepolia 조회 실패 (${result.error?.message ?? method})`);
  return result.result;
}

function quantity(value) {
  requireState(typeof value === 'string' && /^0x[0-9a-f]+$/i.test(value),
    'Arbitrum Sepolia에서 거래 번호나 수수료를 읽을 수 없습니다.');
  return BigInt(value);
}

async function checkWallet() {
  const [network, [account]] = await Promise.all([rpc('eth_chainId'), rpc('eth_accounts')]);
  requireState(network === chainId, 'Arbitrum Sepolia 추가·전환을 눌러 테스트넷을 선택하세요.');
  requireState(account, `MetaMask 연결·권한 갱신을 눌러 배포 지갑 ${shortAddress(plan.config.deployer)}을 연결하세요.`);
  requireState(sameHex(account, plan.config.deployer),
    `연결된 지갑은 ${shortAddress(account)}입니다. 배포 지갑 ${shortAddress(plan.config.deployer)}으로 전환한 뒤 연결·권한을 갱신하세요.`);
  return account;
}

async function selectNetwork() {
  if (await rpc('eth_chainId') === chainId) return;
  try {
    await rpc('wallet_switchEthereumChain', { chainId });
  } catch (error) {
    const code = error.data?.originalError?.code ?? error.code;
    if (code !== 4902) throw error;
    await rpc('wallet_addEthereumChain', arbitrumSepolia);
    if (await rpc('eth_chainId') !== chainId) {
      await rpc('wallet_switchEthereumChain', { chainId });
    }
  }
}

function loadHashes() {
  const hashes = JSON.parse(localStorage.getItem(storageKey) ?? '{}');
  requireState(Object.entries(hashes).every(([role, hash]) => (
    plan.stages.some((stage) => stage.role === role) && hashPattern.test(hash)
  )), '저장된 거래 기록을 확인할 수 없습니다.');
  return hashes;
}

function appendReceipt(stage, hash) {
  const entry = document.createElement('li');
  const link = document.createElement('a');
  link.href = explorer + hash;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  link.textContent = `${label(stage)} · 거래 영수증`;
  entry.append(link);
  receipts.append(entry);
}

async function review() {
  await checkWallet();
  const hashes = loadHashes();
  receipts.replaceChildren();
  for (const stage of plan.stages) {
    const hash = hashes[stage.role];
    if (!hash) return { next: stage, hashes };
    const [receipt, tx] = await Promise.all([
      readChain('eth_getTransactionReceipt', hash), readChain('eth_getTransactionByHash', hash),
    ]);
    if (!receipt || !tx) return { pending: { stage, hash } };
    const expected = stage.transaction;
    requireState(receipt.status === '0x1' && sameHex(receipt.contractAddress, stage.expectedAddress)
      && sameHex(tx.from, expected.from) && tx.to === null && tx.nonce === hex(expected.nonce)
      && tx.value === '0x0' && sameHex(tx.input, expected.data),
    `${label(stage)} 거래가 계획과 일치하지 않습니다. 거래 해시 ${hash}`);
    appendReceipt(stage, hash);
  }
  return { hashes };
}

async function inspectNext(stage) {
  await checkWallet();
  const { from, nonce, data } = stage.transaction;
  const [confirmedNonce, pendingNonce] = (await Promise.all([
    readChain('eth_getTransactionCount', from, 'latest'), readChain('eth_getTransactionCount', from, 'pending'),
  ])).map(quantity);
  requireState(confirmedNonce === BigInt(nonce) && pendingNonce === BigInt(nonce),
    `거래 번호가 다릅니다. 계획 ${nonce}, 네트워크 확정 ${confirmedNonce}, 대기 포함 ${pendingNonce}.`);
  const transaction = { from, data, value: '0x0' };
  const [estimate, price, history] = await Promise.all([
    readChain('eth_estimateGas', transaction), readChain('eth_gasPrice'),
    readChain('eth_feeHistory', '0x1', 'latest', []),
  ]);
  const currentPrice = quantity(price);
  const nextBaseFee = quantity(history?.baseFeePerGas?.at(-1));
  const feeReference = currentPrice > nextBaseFee ? currentPrice : nextBaseFee;
  const feeCap = feeReference * 2n;
  return {
    transaction: { ...transaction, maxFeePerGas: hex(feeCap), maxPriorityFeePerGas: '0x0' },
    cost: quantity(estimate) * currentPrice,
    feeCap,
  };
}

function decimalValue(wei, places) {
  const digits = wei.toString().padStart(places + 1, '0');
  return `${digits.slice(0, -places)}.${digits.slice(-places)}`.replace(/0+$/, '').replace(/\.$/, '');
}

async function showState() {
  const current = await review();
  stageDetails.textContent = '';
  if (current.pending) {
    const { stage, hash } = current.pending;
    status.textContent = `${label(stage)} 거래의 확정을 기다리는 중입니다. 잠시 후 거래 상태를 확인하세요.`;
    stageDetails.textContent = hash;
    return;
  }
  if (!current.next) {
    status.textContent = `배포 거래 ${plan.stages.length}건이 성공했습니다. 거래 해시를 저장하세요.`;
    stageDetails.textContent = `테이블 주소 ${plan.stages.at(-1).expectedAddress}`;
    download.disabled = false;
    return;
  }
  const stage = current.next;
  const { cost, feeCap } = await inspectNext(stage);
  status.textContent = `${plan.stages.indexOf(stage) + 1} / ${plan.stages.length} · ${label(stage)} · 예상 수수료 ${decimalValue(cost, 18)} ETH`;
  stageDetails.textContent = `최대 가스 단가 ${decimalValue(feeCap, 9)} Gwei · 예상 컨트랙트 주소 ${stage.expectedAddress}`;
  approve.disabled = false;
}

async function run(action) {
  if (inProgress) return;
  inProgress = true;
  connect.disabled = networkButton.disabled = refresh.disabled = approve.disabled = download.disabled = true;
  try {
    await navigator.locks.request(storageKey, { ifAvailable: true }, async (lock) => {
      requireState(lock, '다른 배포 탭에서 거래를 확인하고 있습니다.');
      await action();
    });
  } catch (error) {
    approve.disabled = download.disabled = true;
    const code = error.data?.originalError?.code ?? error.code;
    if (code === 4001) {
      status.textContent = 'MetaMask에서 요청을 취소했습니다. 다시 시도할 수 있습니다.';
    } else if (code === 4100) {
      status.textContent = `MetaMask에 이 사이트의 거래 권한이 없습니다. 연결·권한 갱신을 눌러 ${shortAddress(plan.config.deployer)}을 승인하세요.`;
    } else if (/max fee per gas less than block base fee/i.test(error.message ?? '')) {
      status.textContent = '블록의 기본 수수료가 거래 상한을 넘었습니다. 거래 상태 확인을 눌러 새 수수료로 다시 검토하세요.';
    } else {
      status.textContent = error.message;
    }
  } finally {
    connect.disabled = networkButton.disabled = refresh.disabled = false;
    inProgress = false;
  }
}

try {
  requireState(['127.0.0.1', 'localhost'].includes(location.hostname) && /^[0-9a-f]{64}$/.test(planHash ?? ''),
    '승인된 배포 계획을 로컬 배포 주소에서 열어 주세요.');
  plan = await loadPlan();
  const roles = plan.certifiedFunding ? ['sessionRelay', 'table']
    : Object.keys(plan.keyedShuffle && !plan.prefundedMatch ? roleLabels : sessionRoles);
  requireState(plan.chainId === 421614 && plan.matchmaking === 'session' && plan.stages.length === roles.length
    && plan.stages.every((stage, i) => stage.role === roles[i]),
    '이 페이지와 일치하는 세션 테이블 배포 계획을 열어 주세요.');
  wallet.textContent = `Arbitrum Sepolia · 배포 지갑 ${plan.config.deployer}`;
  provider = window.ethereum;
  requireState(provider?.isMetaMask, 'MetaMask 확장 프로그램이 설치된 Chrome에서 이 주소를 열어 주세요.');
  requireState(navigator.locks, '이 페이지는 localhost에서 열어 주세요.');
  localStorage.setItem(storageKey, JSON.stringify(loadHashes()));
  connect.addEventListener('click', () => run(async () => {
    requireState(await rpc('eth_chainId') === chainId,
      'Arbitrum Sepolia 추가·전환을 먼저 누른 뒤 MetaMask 연결·권한 갱신을 누르세요.');
    await rpc('wallet_requestPermissions', { eth_accounts: {} });
    await showState();
  }));
  networkButton.addEventListener('click', () => run(async () => {
    await selectNetwork();
    await showState();
  }));
  refresh.addEventListener('click', () => run(showState));
  approve.addEventListener('click', () => run(async () => {
    const current = await review();
    requireState(current.next, '보낼 거래가 없습니다. 거래 상태를 확인하세요.');
    const { transaction, feeCap } = await inspectNext(current.next);
    const nonce = hex(current.next.transaction.nonce);
    const from = await checkWallet();
    status.textContent = 'MetaMask에서 거래 내용을 확인해 주세요.';
    stageDetails.textContent = `요청한 최대 가스 단가 ${decimalValue(feeCap, 9)} Gwei`;
    const hash = await rpc('eth_sendTransaction', { ...transaction, from, nonce, chainId });
    requireState(hashPattern.test(hash), 'MetaMask가 거래 해시를 반환하지 않았습니다. 활동 기록을 확인하세요.');
    stageDetails.textContent = hash;
    localStorage.setItem(storageKey, JSON.stringify({ ...current.hashes, [current.next.role]: hash }));
    await showState();
  }));
  download.addEventListener('click', () => run(async () => {
    const current = await review();
    requireState(!current.next && !current.pending, '모든 거래가 확정된 뒤 저장할 수 있습니다.');
    const file = new Blob([JSON.stringify(current.hashes, null, 2) + '\n'], { type: 'application/json' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(file);
    link.download = 'showdown-lock-deployment-tx-hashes.json';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    await showState();
  }));
  for (const event of ['accountsChanged', 'chainChanged']) {
    provider.on(event, () => {
      approve.disabled = download.disabled = true;
      if (!inProgress) void run(showState);
    });
  }
  await run(showState);
} catch (error) {
  status.textContent = error.message;
}
