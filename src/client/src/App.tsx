import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  Check,
  Download,
  ExternalLink,
  KeyRound,
  Loader2,
  LogOut,
  Play,
  Power,
  RefreshCw,
  Send,
  ShieldAlert,
  ShieldCheck,
  Smartphone,
  Square,
  Terminal as TerminalIcon,
  Wifi,
  WifiOff,
  X
} from "lucide-react";
import { getConfig, getEnvProfiles, getMe, loginWithToken, logout, stopCodespace } from "./api";
import { TerminalPane, type TerminalPaneHandle } from "./components/TerminalPane";
import type {
  ApprovalRequest,
  PublicConfig,
  ServerMessage,
  SessionSummary,
  UserInfo
} from "../../shared/messages";

const wsProtocol = window.location.protocol === "https:" ? "wss:" : "ws:";

type ConnectionState = "connecting" | "open" | "closed";
type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
};

const terminalKeys = [
  { label: "Enter", data: "\r" },
  { label: "Tab", data: "\t" },
  { label: "Ctrl+C", data: "\x03" },
  { label: "Ctrl+D", data: "\x04" },
  { label: "Esc", data: "\x1b" },
  { label: "↑", data: "\x1b[A" },
  { label: "↓", data: "\x1b[B" },
  { label: "←", data: "\x1b[D" },
  { label: "→", data: "\x1b[C" }
] as const;

const inputHistoryKey = "codexinphone.inputHistory";
const launchPresetsKey = "codexinphone.launchPresets";
const maxInputHistory = 12;

type LaunchPreset = {
  id: string;
  name: string;
  cwd: string;
  args: string;
  envProfile: string;
};

const quickPrompts = [
  { label: "/plan", value: "/plan" },
  { label: "/phase", value: "/phase" },
  {
    label: "깃 상태",
    value: "현재 git 상태를 확인하고 현재 브랜치, 변경된 파일, 가장 안전한 다음 행동을 요약해줘."
  },
  {
    label: "변경 검토",
    value: "현재 git diff를 검토해서 버그, 보안 위험, 빠진 테스트를 찾아줘. 실행 가능한 지적사항을 우선순위로 정리해줘."
  },
  {
    label: "검증 실행",
    value: "이 저장소에 맞는 타입 검사, 테스트, 빌드를 실행해줘. 실패하면 수정하고 통과한 항목을 보고해줘."
  }
] as const;

function launcherRedirectUrl(publicOrigin: string): string | undefined {
  try {
    const target = new URL(publicOrigin);
    if (target.origin === window.location.origin) {
      return undefined;
    }
    if (!window.location.hostname.endsWith(".app.github.dev")) {
      return undefined;
    }
    target.pathname = "/";
    target.search = "";
    target.hash = "";
    return target.toString();
  } catch {
    return undefined;
  }
}

export function App() {
  const terminalRef = useRef<TerminalPaneHandle | null>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const activeSessionIdRef = useRef<string | undefined>(undefined);
  const sessionStatusRef = useRef(new Map<string, SessionSummary["status"]>());
  const [config, setConfig] = useState<PublicConfig | null>(null);
  const [user, setUser] = useState<UserInfo | undefined>();
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | undefined>();
  const [connection, setConnection] = useState<ConnectionState>("closed");
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>();
  const [cwd, setCwd] = useState("");
  const [args, setArgs] = useState("");
  const [envProfiles, setEnvProfiles] = useState<string[]>(["default"]);
  const [selectedEnvProfile, setSelectedEnvProfile] = useState("default");
  const [token, setToken] = useState("");
  const [mobileInput, setMobileInput] = useState("");
  const [inputHistory, setInputHistory] = useState<string[]>(() => readStringList(inputHistoryKey));
  const [launchPresets, setLaunchPresets] = useState<LaunchPreset[]>(readLaunchPresets);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [lastError, setLastError] = useState<string | undefined>();
  const [systemMessage, setSystemMessage] = useState<string | undefined>();
  const [stoppingCodespace, setStoppingCodespace] = useState(false);
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [standalone, setStandalone] = useState(
    () =>
      window.matchMedia("(display-mode: standalone)").matches ||
      Boolean((window.navigator as Navigator & { standalone?: boolean }).standalone)
  );
  const [notificationPermission, setNotificationPermission] = useState<NotificationPermission | "unsupported">(
    () => ("Notification" in window ? Notification.permission : "unsupported")
  );

  const activeSession = useMemo(
    () => sessions.find((session) => session.id === activeSessionId),
    [activeSessionId, sessions]
  );
  const availableEnvProfiles = useMemo(
    () => [...new Set(["default", ...envProfiles])],
    [envProfiles]
  );

  const userId = user?.id;
  const connected = connection === "open";
  const canInstall = Boolean(installPrompt) && !standalone;
  const redirectUrl = useMemo(
    () => (config ? launcherRedirectUrl(config.publicOrigin) : undefined),
    [config]
  );

  useEffect(() => {
    activeSessionIdRef.current = activeSessionId;
  }, [activeSessionId]);

  const send = useCallback((payload: unknown) => {
    const socket = socketRef.current;
    if (socket?.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(payload));
    }
  }, []);

  const attachSession = useCallback(
    (sessionId: string) => {
      setActiveSessionId(sessionId);
      send({ type: "session:attach", sessionId });
    },
    [send]
  );

  const connectSocket = useCallback(() => {
    if (!userId || redirectUrl) {
      return;
    }
    socketRef.current?.close();
    setConnection("connecting");
    const socket = new WebSocket(`${wsProtocol}//${window.location.host}/ws`);
    socketRef.current = socket;

    socket.addEventListener("open", () => setConnection("open"));
    socket.addEventListener("close", () => setConnection("closed"));
    socket.addEventListener("error", () => setLastError("웹소켓 연결에 실패했습니다."));
    socket.addEventListener("message", (event) => {
      const message = JSON.parse(event.data) as ServerMessage;
      switch (message.type) {
        case "hello":
          setConfig(message.config);
          setUser((previous) => (previous?.id === message.user.id ? previous : message.user));
          break;
        case "session:list":
          setSessions(message.sessions);
          for (const session of message.sessions) {
            sessionStatusRef.current.set(session.id, session.status);
          }
          if (!activeSessionIdRef.current && message.sessions.length > 0) {
            const resumable =
              message.sessions.find(
                (session) => session.status === "running" || session.status === "starting"
              ) ?? message.sessions[0];
            activeSessionIdRef.current = resumable.id;
            setActiveSessionId(resumable.id);
            socket.send(JSON.stringify({ type: "session:attach", sessionId: resumable.id }));
          }
          break;
        case "session:created":
          setSessions((previous) => upsertSession(previous, message.session));
          sessionStatusRef.current.set(message.session.id, message.session.status);
          setActiveSessionId(message.session.id);
          break;
        case "session:attached":
          setSessions((previous) => upsertSession(previous, message.session));
          sessionStatusRef.current.set(message.session.id, message.session.status);
          setActiveSessionId(message.session.id);
          terminalRef.current?.reset();
          for (const chunk of message.history) {
            terminalRef.current?.write(chunk.data);
          }
          terminalRef.current?.focus();
          break;
        case "session:updated":
          setSessions((previous) => upsertSession(previous, message.session));
          notifyOnSessionStatusChange(message.session, sessionStatusRef.current);
          break;
        case "terminal:chunk":
          if (message.sessionId === activeSessionIdRef.current || !activeSessionIdRef.current) {
            setActiveSessionId(message.sessionId);
            terminalRef.current?.write(message.chunk.data);
          }
          break;
        case "approval:required":
          setApprovals((previous) => [...previous, message.request]);
          showBrowserNotification("Codex 승인 필요", message.request.reason);
          break;
        case "approval:resolved":
          setApprovals((previous) =>
            previous.filter((request) => request.id !== message.approvalId)
          );
          break;
        case "error":
          setLastError(message.message);
          break;
      }
    });
  }, [redirectUrl, userId]);

  useEffect(() => {
    let cancelled = false;
    async function load() {
      try {
        const [loadedConfig, loadedUser] = await Promise.all([getConfig(), getMe()]);
        if (cancelled) {
          return;
        }
        setConfig(loadedConfig);
        setCwd(loadedConfig.defaultCwd);
        setArgs(loadedConfig.codexArgs.join(" "));
        setUser(loadedUser);
      } catch (error) {
        setAuthError(error instanceof Error ? error.message : String(error));
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }
    void load();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (user && !redirectUrl) {
      connectSocket();
    }
    return () => socketRef.current?.close();
  }, [connectSocket, redirectUrl, user]);

  useEffect(() => {
    window.localStorage.setItem(inputHistoryKey, JSON.stringify(inputHistory));
  }, [inputHistory]);

  useEffect(() => {
    window.localStorage.setItem(launchPresetsKey, JSON.stringify(launchPresets));
  }, [launchPresets]);

  useEffect(() => {
    if (!user || redirectUrl) {
      return;
    }
    let cancelled = false;
    async function loadProfiles() {
      try {
        const profiles = await getEnvProfiles();
        if (!cancelled) {
          setEnvProfiles(profiles);
          setSelectedEnvProfile((current) => (profiles.includes(current) ? current : "default"));
        }
      } catch (error) {
        if (!cancelled) {
          setLastError(error instanceof Error ? error.message : String(error));
        }
      }
    }
    void loadProfiles();
    return () => {
      cancelled = true;
    };
  }, [redirectUrl, user]);

  useEffect(() => {
    if (!redirectUrl) {
      return;
    }
    const timer = window.setTimeout(() => {
      window.location.replace(redirectUrl);
    }, 600);
    return () => window.clearTimeout(timer);
  }, [redirectUrl]);

  useEffect(() => {
    function onBeforeInstallPrompt(event: Event) {
      event.preventDefault();
      setInstallPrompt(event as BeforeInstallPromptEvent);
    }

    function onAppInstalled() {
      setInstallPrompt(null);
      setStandalone(true);
    }

    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    window.addEventListener("appinstalled", onAppInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
      window.removeEventListener("appinstalled", onAppInstalled);
    };
  }, []);

  async function installApp() {
    if (!installPrompt) {
      return;
    }
    await installPrompt.prompt();
    await installPrompt.userChoice.catch(() => undefined);
    setInstallPrompt(null);
  }

  async function requestNotificationPermission() {
    if (!("Notification" in window)) {
      setNotificationPermission("unsupported");
      return;
    }
    const permission = await Notification.requestPermission();
    setNotificationPermission(permission);
  }

  function startSession() {
    const dimensions = terminalRef.current?.dimensions() ?? { cols: 90, rows: 28 };
    send({
      type: "session:create",
      cwd,
      args: splitArgs(args),
      envProfile: selectedEnvProfile === "default" ? undefined : selectedEnvProfile,
      cols: dimensions.cols,
      rows: dimensions.rows
    });
  }

  function terminateSession() {
    if (activeSessionId) {
      send({ type: "session:terminate", sessionId: activeSessionId });
    }
  }

  function sendMobileInput() {
    sendTextInput(mobileInput);
  }

  function sendTextInput(input: string) {
    const data = input.trimEnd();
    if (!activeSessionId || !data) {
      return;
    }
    send({ type: "stdin:append", sessionId: activeSessionId, data: `${data}\r` });
    setInputHistory((previous) => [data, ...previous.filter((item) => item !== data)].slice(0, maxInputHistory));
    setMobileInput("");
    terminalRef.current?.focus();
  }

  function sendQuickPrompt(value: string) {
    if (!activeSessionId || !connected) {
      setMobileInput(value);
      return;
    }
    sendTextInput(value);
  }

  function saveLaunchPreset() {
    const name = window.prompt("프리셋 이름", cwd.split(/[\\/]/).filter(Boolean).at(-1) || "Codex");
    const trimmedName = name?.trim();
    if (!trimmedName) {
      return;
    }

    const preset: LaunchPreset = {
      id: newPresetId(),
      name: trimmedName,
      cwd,
      args,
      envProfile: selectedEnvProfile
    };
    setLaunchPresets((previous) => [preset, ...previous.filter((item) => item.name !== trimmedName)].slice(0, 8));
  }

  function applyLaunchPreset(preset: LaunchPreset) {
    setCwd(preset.cwd);
    setArgs(preset.args);
    setSelectedEnvProfile(preset.envProfile);
  }

  function deleteLaunchPreset(id: string) {
    setLaunchPresets((previous) => previous.filter((preset) => preset.id !== id));
  }

  function sendTerminalKey(data: string) {
    if (!activeSessionId) {
      return;
    }
    send({ type: "stdin:append", sessionId: activeSessionId, data });
    terminalRef.current?.focus();
  }

  function terminalInput(data: string) {
    if (activeSessionId) {
      send({ type: "stdin:append", sessionId: activeSessionId, data });
    }
  }

  function resize(cols: number, rows: number) {
    if (activeSessionId) {
      send({ type: "session:resize", sessionId: activeSessionId, cols, rows });
    }
  }

  async function submitToken() {
    try {
      const loggedIn = await loginWithToken(token);
      setUser(loggedIn);
      setAuthError(undefined);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : String(error));
    }
  }

  async function doLogout() {
    await logout();
    socketRef.current?.close();
    setUser(undefined);
    setSessions([]);
    setActiveSessionId(undefined);
  }

  async function requestCodespaceStop() {
    const activeConfig = config;
    if (!activeConfig?.codespace?.canStop || stoppingCodespace) {
      return;
    }
    const confirmed = window.confirm(
      "지금 GitHub Codespace를 중지할까요? 휴대폰 앱 연결이 끊깁니다. 다시 필요할 때 GitHub Codespaces에서 켜면 됩니다."
    );
    if (!confirmed) {
      return;
    }
    setStoppingCodespace(true);
    setLastError(undefined);
    try {
      await stopCodespace();
      setSystemMessage("Codespace 중지를 요청했습니다. 필요할 때 GitHub Codespaces에서 다시 열어주세요.");
      window.setTimeout(() => {
        window.location.href = activeConfig.codespace?.manageUrl || "https://github.com/codespaces";
      }, 1500);
    } catch (error) {
      setLastError(error instanceof Error ? error.message : String(error));
      setStoppingCodespace(false);
    }
  }

  if (loading || !config) {
    return (
      <main className="loadingShell">
        <Loader2 className="spin" size={26} />
      </main>
    );
  }

  if (redirectUrl) {
    return (
      <main className="loginShell">
        <section className="loginPanel" aria-label="최신 주소 실행 도우미">
          <div className="brandRow">
            <span className="brandMark">
              <RefreshCw className="spin" size={22} />
            </span>
            <div>
              <h1>최신 주소로 여는 중</h1>
              <p>고정 Codespaces 주소에서 현재 휴대폰 앱 주소로 이동합니다.</p>
            </div>
          </div>
          <div className="authActions">
            <a className="primaryButton" href={redirectUrl}>
              <TerminalIcon size={18} />
              현재 앱 열기
            </a>
          </div>
          <dl className="loginFacts">
            <div>
              <dt>현재 주소</dt>
              <dd>{config.publicOrigin}</dd>
            </div>
          </dl>
        </section>
      </main>
    );
  }

  if (!user) {
    return (
      <main className="loginShell">
        <section className="loginPanel" aria-label="로그인">
          <div className="brandRow">
            <span className="brandMark">
              <Smartphone size={22} />
            </span>
            <div>
              <h1>Codex in Phone</h1>
              <p>노트북의 Codex CLI를 휴대폰에서 제어합니다.</p>
            </div>
          </div>

          <div className="authActions">
            {canInstall && (
              <button className="ghostButton" type="button" onClick={() => void installApp()}>
                <Download size={18} />
                앱 설치
              </button>
            )}
            {config.authMode === "github" && (
              <a className="primaryButton" href="/auth/github">
                <KeyRound size={18} />
                GitHub 로그인
              </a>
            )}
            {config.authMode === "token" && (
              <form
                className="tokenForm"
                onSubmit={(event) => {
                  event.preventDefault();
                  void submitToken();
                }}
              >
                <label>
                  연결 토큰
                  <input
                    value={token}
                    onChange={(event) => setToken(event.target.value)}
                    type="password"
                    autoComplete="one-time-code"
                  />
                </label>
                <button className="primaryButton" type="submit">
                  <KeyRound size={18} />
                  연결
                </button>
              </form>
            )}
          </div>

          <dl className="loginFacts">
            <div>
              <dt>연결 주소</dt>
              <dd>{config.publicOrigin}</dd>
            </div>
            <div>
              <dt>실행 명령</dt>
              <dd>{config.codexCommand}</dd>
            </div>
            <div>
              <dt>접속 방식</dt>
              <dd>Tailscale 또는 Cloudflare Tunnel 권장</dd>
            </div>
          </dl>

          {authError && <p className="errorText">{authError}</p>}
        </section>
      </main>
    );
  }

  return (
    <main className="appShell">
      <header className="topbar">
        <div className="brandCompact">
          <TerminalIcon size={19} />
          <span>Codex in Phone</span>
        </div>
        <div className="statusCluster">
          <span className={`pill ${connected ? "ok" : "warn"}`}>
            {connected ? <Wifi size={15} /> : <WifiOff size={15} />}
            {displayConnectionState(connection)}
          </span>
          <button className="iconButton" type="button" onClick={connectSocket} title="다시 연결">
            <RefreshCw size={18} />
          </button>
          {canInstall && (
            <button className="iconButton" type="button" onClick={() => void installApp()} title="앱 설치">
              <Download size={18} />
            </button>
          )}
          {notificationPermission !== "unsupported" && notificationPermission !== "granted" && (
            <button
              className="iconButton"
              type="button"
              onClick={() => void requestNotificationPermission()}
              title="알림 켜기"
            >
              <Bell size={18} />
            </button>
          )}
          {config.codespace && (
            <a
              className="iconButton"
              href={config.codespace.manageUrl}
              target="_blank"
              rel="noreferrer"
              title="Codespace 관리"
            >
              <ExternalLink size={18} />
            </a>
          )}
          {config.codespace?.canStop && (
            <button
              className="iconButton dangerIcon"
              type="button"
              onClick={() => void requestCodespaceStop()}
              title="Codespace 중지"
              disabled={stoppingCodespace}
            >
              {stoppingCodespace ? <Loader2 className="spin" size={18} /> : <Power size={18} />}
            </button>
          )}
          <button className="iconButton" type="button" onClick={() => void doLogout()} title="로그아웃">
            <LogOut size={18} />
          </button>
        </div>
      </header>

      <section className="controlBand" aria-label="세션 제어">
        <label>
          작업 폴더
          <input value={cwd} onChange={(event) => setCwd(event.target.value)} />
        </label>
        <label>
          실행 인자
          <input value={args} onChange={(event) => setArgs(event.target.value)} />
        </label>
        <label>
          환경 프로필
          <select
            value={selectedEnvProfile}
            onChange={(event) => setSelectedEnvProfile(event.target.value)}
          >
            {availableEnvProfiles.map((profile) => (
              <option key={profile} value={profile}>
                {displayEnvProfileName(profile)}
              </option>
            ))}
          </select>
        </label>
        <div className="buttonGroup">
          <button className="primaryButton" type="button" onClick={startSession} disabled={!connected}>
            <Play size={17} />
            시작
          </button>
          <button
            className="dangerButton"
            type="button"
            onClick={terminateSession}
            disabled={!activeSessionId}
          >
            <Square size={16} />
            중지
          </button>
        </div>
      </section>

      <section className="workspace">
        <aside className="sidebar" aria-label="세션과 상태">
          <div className="userBox">
            <ShieldCheck size={18} />
            <div>
              <strong>{user.displayName}</strong>
              <span>{user.email || user.login || displayAuthMode(user.authMode)}</span>
            </div>
          </div>

          <div className="sessionList">
            <h2>세션</h2>
            {sessions.length === 0 && <p className="muted">아직 세션이 없습니다.</p>}
            {sessions.map((session) => (
              <button
                key={session.id}
                className={session.id === activeSessionId ? "sessionItem active" : "sessionItem"}
                type="button"
                onClick={() => attachSession(session.id)}
              >
                <span>{session.command}</span>
                <small>{displaySessionStatus(session.status)}</small>
              </button>
            ))}
          </div>

          <div className="presetBox">
            <h2>시작 프리셋</h2>
            <button className="ghostButton compact" type="button" onClick={saveLaunchPreset}>
              <Check size={16} />
              현재 설정 저장
            </button>
            {launchPresets.length === 0 && <p className="muted">저장된 프리셋이 없습니다.</p>}
            {launchPresets.map((preset) => (
              <div className="presetRow" key={preset.id}>
                <button className="presetItem" type="button" onClick={() => applyLaunchPreset(preset)}>
                  <span>{preset.name}</span>
                  <small>{displayEnvProfileName(preset.envProfile)}</small>
                </button>
                <button
                  className="iconButton compactIcon"
                  type="button"
                  onClick={() => deleteLaunchPreset(preset.id)}
                  title={`${preset.name} 삭제`}
                >
                  <X size={15} />
                </button>
              </div>
            ))}
          </div>

          {config.codespace && (
            <div className="codespaceBox">
              <h2>Codespace</h2>
              <span>{config.codespace.name || "GitHub Codespaces"}</span>
              <a
                className="ghostButton compact"
                href={config.codespace.manageUrl}
                target="_blank"
                rel="noreferrer"
              >
                <ExternalLink size={16} />
                관리
              </a>
              {config.codespace.canStop ? (
                <button
                  className="dangerButton compact"
                  type="button"
                  onClick={() => void requestCodespaceStop()}
                  disabled={stoppingCodespace}
                >
                  {stoppingCodespace ? <Loader2 className="spin" size={16} /> : <Power size={16} />}
                  중지
                </button>
              ) : (
                <small className="muted">GitHub에서 중지하거나 다시 시작하세요.</small>
              )}
            </div>
          )}

          <div className="keyStatus">
            <h2>AI 키</h2>
            {Object.entries(config.aiEnvStatus).map(([key, present]) => (
              <span key={key} className={present ? "key present" : "key missing"}>
                {present ? <Check size={13} /> : <X size={13} />}
                {key}
              </span>
            ))}
          </div>
        </aside>

        <section className="terminalArea" aria-label="터미널">
          {approvals.map((approval) => (
            <div className="approvalBanner" key={approval.id}>
              <ShieldAlert size={18} />
              <div>
                <strong>{approval.reason}</strong>
                <code>{approval.preview}</code>
              </div>
              <button
                className="primaryButton compact"
                type="button"
                onClick={() => send({ type: "approval:approve", approvalId: approval.id })}
              >
                <Check size={16} />
                승인
              </button>
              <button
                className="ghostButton compact"
                type="button"
                onClick={() => send({ type: "approval:deny", approvalId: approval.id })}
              >
                <X size={16} />
                거부
              </button>
            </div>
          ))}

          <div className="terminalFrame">
            <div className="terminalMeta">
              <span>{activeSession ? activeSession.cwd : "활성 세션 없음"}</span>
              <span>{activeSession ? displaySessionStatus(activeSession.status) : "대기 중"}</span>
            </div>
            <TerminalPane
              ref={terminalRef}
              onInput={terminalInput}
              onResize={resize}
              disabled={!activeSessionId || !connected}
            />
          </div>

          <div className="terminalKeys" aria-label="터미널 단축키">
            {terminalKeys.map((key) => (
              <button
                key={key.label}
                className="keyButton"
                type="button"
                onClick={() => sendTerminalKey(key.data)}
                disabled={!activeSessionId || !connected}
              >
                {key.label}
              </button>
            ))}
          </div>

          <div className="quickCommands" aria-label="Codex 빠른 명령">
            {quickPrompts.map((prompt) => (
              <button
                key={prompt.label}
                className="quickCommandButton"
                type="button"
                onClick={() => sendQuickPrompt(prompt.value)}
                disabled={!activeSessionId}
              >
                <TerminalIcon size={15} />
                {prompt.label}
              </button>
            ))}
          </div>

          <form
            className="mobileComposer"
            onSubmit={(event) => {
              event.preventDefault();
              sendMobileInput();
            }}
          >
            <textarea
              value={mobileInput}
              onChange={(event) => setMobileInput(event.target.value)}
              aria-label="메시지 입력"
              placeholder="휴대폰 키보드 입력"
              disabled={!activeSessionId}
              rows={3}
              onKeyDown={(event) => {
                if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                  event.preventDefault();
                  sendMobileInput();
                }
              }}
            />
            <button
              className="primaryButton square"
              type="submit"
              disabled={!activeSessionId}
              aria-label="입력 보내기"
            >
              <Send size={18} />
            </button>
          </form>

          {inputHistory.length > 0 && (
            <div className="recentPrompts" aria-label="최근 입력">
              {inputHistory.slice(0, 4).map((item) => (
                <button
                  className="recentPrompt"
                  type="button"
                  key={item}
                  onClick={() => setMobileInput(item)}
                  disabled={!activeSessionId}
                >
                  {item}
                </button>
              ))}
            </div>
          )}

          {systemMessage && <p className="infoText">{systemMessage}</p>}
          {lastError && <p className="errorText">{lastError}</p>}
        </section>
      </section>
    </main>
  );
}

function upsertSession(sessions: SessionSummary[], next: SessionSummary): SessionSummary[] {
  const exists = sessions.some((session) => session.id === next.id);
  if (!exists) {
    return [next, ...sessions];
  }
  return sessions.map((session) => (session.id === next.id ? next : session));
}

function splitArgs(input: string): string[] {
  const trimmed = input.trim();
  if (!trimmed) {
    return [];
  }
  const matches = trimmed.match(/"([^"]*)"|'([^']*)'|[^\s]+/g) ?? [];
  return matches.map((item) => item.replace(/^["']|["']$/g, ""));
}

function readStringList(key: string): string[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) || "[]") as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string").slice(0, maxInputHistory);
  } catch {
    return [];
  }
}

function readLaunchPresets(): LaunchPreset[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(launchPresetsKey) || "[]") as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }

    return parsed
      .filter((item): item is LaunchPreset => {
        if (!item || typeof item !== "object") {
          return false;
        }
        const preset = item as Partial<LaunchPreset>;
        return (
          typeof preset.id === "string" &&
          typeof preset.name === "string" &&
          typeof preset.cwd === "string" &&
          typeof preset.args === "string" &&
          typeof preset.envProfile === "string"
        );
      })
      .slice(0, 8);
  } catch {
    return [];
  }
}

function newPresetId(): string {
  return window.crypto.randomUUID?.() ?? `preset-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function notifyOnSessionStatusChange(
  session: SessionSummary,
  statuses: Map<string, SessionSummary["status"]>
): void {
  const previous = statuses.get(session.id);
  statuses.set(session.id, session.status);
  if (!previous || previous === session.status) {
    return;
  }
  if (session.status === "exited" || session.status === "failed" || session.status === "terminated") {
    showBrowserNotification("Codex 세션 상태 변경", `${session.command} ${displaySessionStatus(session.status)}`);
  }
}

function displayConnectionState(state: ConnectionState): string {
  switch (state) {
    case "connecting":
      return "연결 중";
    case "open":
      return "연결됨";
    case "closed":
      return "끊김";
  }
}

function displaySessionStatus(status: SessionSummary["status"]): string {
  switch (status) {
    case "starting":
      return "시작 중";
    case "running":
      return "실행 중";
    case "exited":
      return "종료됨";
    case "terminated":
      return "중지됨";
    case "failed":
      return "실패";
  }
}

function displayAuthMode(authMode: UserInfo["authMode"]): string {
  switch (authMode) {
    case "github":
      return "GitHub 로그인";
    case "token":
      return "토큰 로그인";
    case "dev":
      return "개발 모드";
  }
}

function displayEnvProfileName(profile: string): string {
  return profile === "default" ? "기본값" : profile;
}

function showBrowserNotification(title: string, body: string): void {
  if (!("Notification" in window) || Notification.permission !== "granted") {
    return;
  }

  const options: NotificationOptions = {
    body,
    icon: "/icon-192.png",
    tag: "codexinphone"
  };
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.ready
      .then((registration) => registration.showNotification(title, options))
      .catch(() => new Notification(title, options));
    return;
  }
  new Notification(title, options);
}
