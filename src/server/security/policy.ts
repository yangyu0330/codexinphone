import type { ApprovalRequest } from "../../shared/messages.js";

export type PolicyDecision =
  | { action: "allow" }
  | {
      action: "approval_required";
      reason: string;
      preview: string;
    };

const riskyPatterns: Array<{ pattern: RegExp; reason: string }> = [
  {
    pattern: /\brm\s+-rf\b/i,
    reason: "재귀 삭제 명령은 휴대폰에서 명시적으로 승인해야 합니다."
  },
  {
    pattern: /\bRemove-Item\b[\s\S]{0,120}-Recurse\b/i,
    reason: "PowerShell 재귀 삭제 명령은 휴대폰에서 명시적으로 승인해야 합니다."
  },
  {
    pattern: /\bgit\s+push\b[\s\S]{0,80}\b--force\b/i,
    reason: "강제 push는 원격 기록을 덮어쓸 수 있습니다."
  },
  {
    pattern: /\b(cat|type|Get-Content)\b[\s\S]{0,80}(\.env|id_rsa|id_ed25519|credentials|token)/i,
    reason: "인증 정보 파일을 읽으면 휴대폰 터미널에 비밀값이 노출될 수 있습니다."
  },
  {
    pattern: /\b(curl|Invoke-WebRequest|iwr|wget)\b[\s\S]{0,160}\b(upload|transfer|webhook|pastebin|gist)\b/i,
    reason: "로컬 출력을 외부 주소로 업로드하려면 승인이 필요합니다."
  },
  {
    pattern: /\bSet-ExecutionPolicy\b/i,
    reason: "PowerShell 실행 정책 변경은 승인이 필요합니다."
  }
];

export function inspectTerminalInput(input: string): PolicyDecision {
  const normalized = input.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "");
  for (const rule of riskyPatterns) {
    if (rule.pattern.test(normalized)) {
      return {
        action: "approval_required",
        reason: rule.reason,
        preview: normalized.slice(0, 500)
      };
    }
  }
  return { action: "allow" };
}

export function toApprovalRequest(
  id: string,
  sessionId: string,
  decision: Extract<PolicyDecision, { action: "approval_required" }>
): ApprovalRequest {
  return {
    id,
    sessionId,
    reason: decision.reason,
    preview: decision.preview,
    createdAt: new Date().toISOString()
  };
}
