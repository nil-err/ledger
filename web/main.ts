interface HealthResponse {
  status: "ok" | "error";
  database: "ok" | "unavailable";
  initialized?: boolean;
  timestamp: string;
}

async function refreshHealth(): Promise<void> {
  const pill = document.getElementById("health-pill");
  const text = document.getElementById("health-text");
  const dbEl = document.getElementById("health-db");
  const tsEl = document.getElementById("health-ts");

  if (!pill || !text || !dbEl || !tsEl) {
    return;
  }

  try {
    const response = await fetch("/healthz", {
      headers: { Accept: "application/json" },
    });
    const data = (await response.json()) as HealthResponse;

    if (response.ok && data.status === "ok") {
      pill.dataset.state = "ok";
      text.textContent = data.initialized ? "服务正常（已初始化）" : "服务正常（待初始化）";
    } else {
      pill.dataset.state = "error";
      text.textContent = "服务异常";
    }

    dbEl.textContent = data.database;
    tsEl.textContent = data.timestamp;
  } catch {
    pill.dataset.state = "error";
    text.textContent = "无法连接服务";
    dbEl.textContent = "unavailable";
    tsEl.textContent = "—";
  }
}

void refreshHealth();
