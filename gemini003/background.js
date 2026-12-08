// background.js

// ==========================================
// 0. 全局状态管理
// ==========================================
const CLIENT_ID = "bot_003";
const WS_URL = `ws://127.0.0.1:9091/ws/${CLIENT_ID}`;
const DEBUG_STATUS = false;
let socket = null;
let heartbeatInterval = null;
let reconnectTimer = null;
let isConnecting = false;
let preloadTabId = null;
let preloadState = "idle";
let preloadRestoreTimer = null;
let preloadLoadListener = null;
let preloadPrepareTimer = null;
let preloadAttemptId = 0;
let preloadPrepareStarted = false;
let preloadReadyAt = 0;
let preloadHealthCheckFailures = 0;
let preloadHealthCheckInFlight = false;
// 独立于标签页清理状态，避免每次重建都把连续失败次数清零。
let preloadConsecutiveFailures = 0;
let preloadEnabled = false;
const ENABLE_USAGE_POLLING = !DEBUG_STATUS;
const PRELOAD_PREPARE_TIMEOUT = 20000;
const PRELOAD_MAX_CONSECUTIVE_FAILURES = 3;
const TAB_HEALTH_CHECK_INTERVAL = 5000;
const TAB_HEALTH_CHECK_GRACE = 10000;
const TAB_HEALTH_MAX_FAILURES = 3;
const PRELOAD_HEALTH_MAX_FAILURES = 2;
const MAX_TASK_TAB_CRASH_RETRY = 2;
const CONVERSATION_LOST_ERROR = "对话窗口丢失了。";
const MAX_CONVERSATION_LOST_RETRY = 1;
const CHATGPT_RETRYABLE_ERRORS = [
    "提示词限制或者触发品牌保护。",
    "找不到可点击的发送按钮",
    "找不到 ChatGPT 输入框"
];
const GEMINI_PRELOAD_RESULT_URL = "https://ixspy.com/api/gemini/t-result";
const GEMINI_USAGE_URL = "https://gemini.google.com/usage";
const GEMINI_USAGE_POST_URL = "https://ixspy.com/api/gemini/receive-line-info";
const GEMINI_USAGE_INTERVAL_MS = 5 * 60 * 1000;
const GEMINI_USAGE_PAGE_TIMEOUT = 30000;
const GEMINI_USAGE_MESSAGE_TIMEOUT = 20000;
const AUTH_CODE_STORAGE_KEY = "gemini_bot_code";
const CHATGPT_WORK_CHECK_URL = "https://chatgpt.com/";
const ENABLE_CHATGPT_LIBRARY_CLEANUP = false;
const CHATGPT_LIBRARY_CLEANUP_URL = "https://chatgpt.com/space?tab=all";
const CHATGPT_LIBRARY_CLEANUP_ROUNDS = 2;
const CHATGPT_LIBRARY_CLEANUP_TIMEOUT = 6 * 60 * 1000;
const CHATGPT_LIBRARY_CLEANUP_SETTLE_DELAY = 5000;
const CHATGPT_WORK_CHECK_TIMEOUT = 5 * 60 * 1000;
const CHATGPT_WORK_CHECK_PROMPTS = [
    "帮我看一下当前热门的新闻",
    "帮我查询一下今天的天气"
];

function captureAuthCallbackUrl(url) {
    if (!url) return;

    let parsedUrl = null;
    try {
        parsedUrl = new URL(url);
    } catch (error) {
        return;
    }

    if (parsedUrl.hostname !== "localhost" || parsedUrl.pathname !== "/auth/callback") return;

    const code = parsedUrl.searchParams.get("code");
    if (!code) return;

    chrome.storage.local.set({ [AUTH_CODE_STORAGE_KEY]: code }, () => {
        if (chrome.runtime.lastError) {
            console.warn("[Auth] 授权 code 保存失败:", chrome.runtime.lastError.message);
            return;
        }
        console.log("[Auth] 已截获并保存授权 code");
    });
}

// --- 核心：任务生命周期注册表 ---
// Key: task_id (String)
// Value: { 
//    tab_id: Number, 
//    download_timer: Number|null, 
//    is_waiting_download: Boolean 
// }
const taskRegistry = new Map();

// --- 辅助：下载ID与任务ID的映射 ---
// Key: downloadId (Number), Value: task_id (String)
const downloadIdMap = new Map();

// --- 辅助：跨域抓图请求暂存 (保留原有功能) ---
// Key: tabId (Number), Value: sendResponse (Function)
const pendingRequests = new Map();

// 用于标记当前正在尝试发起下载的任务
let currentPendingDownloadTask = null;
let usagePollingTimer = null;
let usageCollectionInProgress = false;
let usageTabId = null;
let usageLoadListener = null;
let usageTimeoutId = null;
let chatgptWorkCheckSequence = 0;
let chatgptWorkCheckInProgress = false;
let chatgptWorkCheckTabId = null;
let chatgptWorkCheckLoadListener = null;
let chatgptWorkCheckTimeoutId = null;

function clearUsageRuntime() {
    if (usageLoadListener) {
        chrome.tabs.onUpdated.removeListener(usageLoadListener);
        usageLoadListener = null;
    }

    if (usageTimeoutId) {
        clearTimeout(usageTimeoutId);
        usageTimeoutId = null;
    }
}

function cleanupUsageCollection() {
    const tabId = usageTabId;
    console.log(`[Usage] 清理本轮状态, tabId=${tabId || "none"}`);
    clearUsageRuntime();
    usageCollectionInProgress = false;
    usageTabId = null;

    if (tabId) {
        chrome.tabs.remove(tabId, () => {
            if (chrome.runtime.lastError) {}
        });
    }
}

async function postUsageSnapshot(snapshot) {
    console.log("[Usage] 准备推送 usage 数据:", snapshot);
    await fetch(GEMINI_USAGE_POST_URL, {
        method: "POST",
        headers: {
            "Content-Type": "application/json"
        },
        body: JSON.stringify({
            ...snapshot,
            clientId: CLIENT_ID
        })
    });
    console.log("[Usage] usage 数据推送完成");
}

function hasRunningChatgptTask() {
    for (const taskData of taskRegistry.values()) {
        if (taskData && taskData.task_source === "chatgpt") return true;
    }
    return false;
}

function clearChatgptWorkCheckRuntime() {
    if (chatgptWorkCheckLoadListener) {
        chrome.tabs.onUpdated.removeListener(chatgptWorkCheckLoadListener);
        chatgptWorkCheckLoadListener = null;
    }

    if (chatgptWorkCheckTimeoutId) {
        clearTimeout(chatgptWorkCheckTimeoutId);
        chatgptWorkCheckTimeoutId = null;
    }
}

function cleanupChatgptWorkCheck() {
    const tabId = chatgptWorkCheckTabId;
    clearChatgptWorkCheckRuntime();
    chatgptWorkCheckInProgress = false;
    chatgptWorkCheckTabId = null;

    if (tabId) {
        chrome.tabs.remove(tabId, () => {
            if (chrome.runtime.lastError) {}
        });
    }
}

async function postChatgptWorkCheckResult(sequence, success) {
    const payload = { clientId: CLIENT_ID, success };
    console.log("[ChatGPT Work Check] 准备上报结果:", payload);
    await fetch(GEMINI_USAGE_POST_URL, {
        method: "POST",
        headers: {
            "Content-Type": "application/json"
        },
        body: JSON.stringify(payload)
    });
    console.log("[ChatGPT Work Check] 结果上报完成");
}

function waitForTabComplete(tabId, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
        const timeoutId = setTimeout(() => {
            if (chatgptWorkCheckLoadListener === onTabReady) {
                chrome.tabs.onUpdated.removeListener(onTabReady);
                chatgptWorkCheckLoadListener = null;
            }
            reject(new Error("ChatGPT Work check page load timed out"));
        }, timeoutMs);

        const finish = () => {
            clearTimeout(timeoutId);
            if (chatgptWorkCheckLoadListener === onTabReady) {
                chrome.tabs.onUpdated.removeListener(onTabReady);
                chatgptWorkCheckLoadListener = null;
            }
            resolve();
        };

        function onTabReady(updatedTabId, changeInfo) {
            if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
            finish();
        }

        chatgptWorkCheckLoadListener = onTabReady;
        chrome.tabs.onUpdated.addListener(onTabReady);

        chrome.tabs.get(tabId, (tab) => {
            if (chrome.runtime.lastError || !tab || tab.id !== tabId) return;
            if (tab.status === "complete") finish();
        });
    });
}

function sendChatgptWorkCheckMessage(tabId, sequence) {
    const prompt = CHATGPT_WORK_CHECK_PROMPTS[(sequence - 1) % CHATGPT_WORK_CHECK_PROMPTS.length];
    return Promise.race([
        chrome.tabs.sendMessage(tabId, {
            action: "type_and_send",
            is_continue: false,
            text: prompt,
            image: [],
            task_id: `chatgpt_work_check_${sequence}`,
            task_action: "generate_text",
            task_model: "",
            source: "chatgpt",
            chat_surface: "work"
        }),
        new Promise((_, reject) => {
            setTimeout(() => reject(new Error("ChatGPT Work check execution timed out")), CHATGPT_WORK_CHECK_TIMEOUT);
        })
    ]);
}

function waitForAuxiliaryTabComplete(tabId, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
        let settled = false;
        const finish = (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timeoutId);
            chrome.tabs.onUpdated.removeListener(onTabReady);
            if (error) reject(error);
            else resolve();
        };
        const timeoutId = setTimeout(() => {
            finish(new Error("ChatGPT library page load timed out"));
        }, timeoutMs);
        function onTabReady(updatedTabId, changeInfo) {
            if (updatedTabId === tabId && changeInfo.status === "complete") finish();
        }

        chrome.tabs.onUpdated.addListener(onTabReady);
        chrome.tabs.get(tabId, (tab) => {
            if (chrome.runtime.lastError || !tab || tab.id !== tabId) return;
            if (tab.status === "complete") finish();
        });
    });
}

async function sendChatgptLibraryCleanupMessage(tabId) {
    const startedAt = Date.now();
    while (true) {
        try {
            return await chrome.tabs.sendMessage(tabId, {
                action: "run_library_cleanup",
                max_rounds: 1
            });
        } catch (error) {
            const message = error && error.message ? error.message : String(error);
            const contentScriptNotReady = /Receiving end does not exist|Could not establish connection/i.test(message);
            if (!contentScriptNotReady || Date.now() - startedAt >= 30000) throw error;
            await sleepForChatgptWorkCheck(500);
        }
    }
}

async function runChatgptLibraryCleanupForWork() {
    let cleanupTabId = null;
    let completedRounds = 0;
    try {
        const tab = await new Promise((resolve, reject) => {
            chrome.tabs.create({ url: CHATGPT_LIBRARY_CLEANUP_URL, active: false }, (newTab) => {
                if (chrome.runtime.lastError || !newTab || !newTab.id) {
                    reject(new Error(chrome.runtime.lastError ? chrome.runtime.lastError.message : "ChatGPT library tab create failed"));
                    return;
                }
                resolve(newTab);
            });
        });
        cleanupTabId = tab.id;
        await waitForAuxiliaryTabComplete(cleanupTabId);

        const loadedTab = await chrome.tabs.get(cleanupTabId);
        let loadedUrl = null;
        try {
            loadedUrl = new URL(loadedTab.url || "");
        } catch (error) {}
        if (
            !loadedUrl ||
            loadedUrl.hostname !== "chatgpt.com" ||
            loadedUrl.pathname !== "/space" ||
            loadedUrl.searchParams.get("tab") !== "all"
        ) {
            console.warn("[ChatGPT Library Cleanup] 页面不正确，直接关闭标签页:", loadedTab.url);
            return { success: false, exit: true, reason: "页面不正确" };
        }

        await sleepForChatgptWorkCheck(2000);
        let lastResponse = null;
        for (let round = 1; round <= CHATGPT_LIBRARY_CLEANUP_ROUNDS; round += 1) {
            console.log(`[ChatGPT Library Cleanup] 开始第 ${round}/${CHATGPT_LIBRARY_CLEANUP_ROUNDS} 轮`);
            lastResponse = await Promise.race([
                sendChatgptLibraryCleanupMessage(cleanupTabId),
                new Promise((_, reject) => {
                    setTimeout(() => reject(new Error("ChatGPT library cleanup timed out")), CHATGPT_LIBRARY_CLEANUP_TIMEOUT);
                })
            ]);
            if (!lastResponse || lastResponse.success !== true) {
                throw new Error(lastResponse && lastResponse.error ? lastResponse.error : "ChatGPT library cleanup failed");
            }
            completedRounds += lastResponse.completedRounds || 0;
            console.log(`[ChatGPT Library Cleanup] 第 ${round} 轮结果:`, lastResponse);
            if (lastResponse.empty === true || round >= CHATGPT_LIBRARY_CLEANUP_ROUNDS) break;

            console.log(`[ChatGPT Library Cleanup] 第 ${round} 轮删除完成，等待页面更新后刷新继续`);
            await sleepForChatgptWorkCheck(CHATGPT_LIBRARY_CLEANUP_SETTLE_DELAY);
            await new Promise((resolve, reject) => {
                chrome.tabs.reload(cleanupTabId, {}, () => {
                    if (chrome.runtime.lastError) {
                        reject(new Error(chrome.runtime.lastError.message));
                        return;
                    }
                    resolve();
                });
            });
            await waitForAuxiliaryTabComplete(cleanupTabId);
            await sleepForChatgptWorkCheck(CHATGPT_LIBRARY_CLEANUP_SETTLE_DELAY);
        }
        console.log("[ChatGPT Library Cleanup] Work 同步清理结束:", lastResponse);
        return { ...(lastResponse || { success: true, empty: true }), completedRounds };
    } catch (error) {
        console.warn("[ChatGPT Library Cleanup] Work 同步清理退出:", error);
        return { success: false, completedRounds, error: error && error.message ? error.message : String(error) };
    } finally {
        if (cleanupTabId) {
            chrome.tabs.remove(cleanupTabId, () => {
                if (chrome.runtime.lastError) {
                    console.warn("[ChatGPT Library Cleanup] 关闭标签页时提示:", chrome.runtime.lastError.message);
                }
            });
        }
    }
}

async function runChatgptWorkCheck() {
    if (chatgptWorkCheckInProgress) {
        console.log("[ChatGPT Work Check] 已有检查进行中，跳过本轮");
        return { success: false, skipped: true, reason: "已有检查进行中" };
    }

    if (hasRunningChatgptTask()) {
        console.log("[ChatGPT Work Check] 当前有 ChatGPT 任务执行中，跳过检查");
        return { success: false, skipped: true, reason: "当前有 ChatGPT 任务执行中" };
    }

    chatgptWorkCheckInProgress = true;
    const sequence = ++chatgptWorkCheckSequence;
    console.log(`[ChatGPT Work Check] 开始第 ${sequence} 次检查`);
    const libraryCleanupPromise = ENABLE_CHATGPT_LIBRARY_CLEANUP
        ? runChatgptLibraryCleanupForWork()
        : null;
    let workCheckResult = null;

    try {
        const tab = await new Promise((resolve, reject) => {
            chrome.tabs.create({ url: CHATGPT_WORK_CHECK_URL, active: false }, (newTab) => {
                if (chrome.runtime.lastError || !newTab || !newTab.id) {
                    reject(new Error(chrome.runtime.lastError ? chrome.runtime.lastError.message : "ChatGPT tab create failed"));
                    return;
                }
                resolve(newTab);
            });
        });

        chatgptWorkCheckTabId = tab.id;
        await waitForTabComplete(tab.id);
        await sleepForChatgptWorkCheck(3000);
        const response = await sendChatgptWorkCheckMessage(tab.id, sequence);
        if (!response || response.success !== true) {
            throw new Error(response && response.error ? response.error : "ChatGPT Work check content script failed");
        }
        await postChatgptWorkCheckResult(sequence, true);
        workCheckResult = { success: true, sequence };
        return workCheckResult;
    } catch (error) {
        console.warn(`[ChatGPT Work Check] 第 ${sequence} 次检查失败:`, error);
        try {
            await postChatgptWorkCheckResult(sequence, false);
        } catch (postError) {
            console.warn("[ChatGPT Work Check] 失败结果上报失败:", postError);
        }
        workCheckResult = { success: false, sequence, error: error && error.message ? error.message : String(error) };
        return workCheckResult;
    } finally {
        if (libraryCleanupPromise) {
            const libraryCleanupResult = await libraryCleanupPromise;
            if (workCheckResult) workCheckResult.libraryCleanup = libraryCleanupResult;
            if (!libraryCleanupResult.success) {
                console.warn("[ChatGPT Library Cleanup] 清理未完成:", libraryCleanupResult);
            }
        }
        cleanupChatgptWorkCheck();
    }
}

function sleepForChatgptWorkCheck(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function requestUsageSnapshot(tabId) {
    return new Promise((resolve, reject) => {
        console.log(`[Usage] 向 tab ${tabId} 请求页面采集`);
        const timer = setTimeout(() => {
            reject(new Error("Usage snapshot request timed out"));
        }, GEMINI_USAGE_MESSAGE_TIMEOUT);

        chrome.tabs.sendMessage(tabId, { action: "collect_usage_snapshot" }).then((response) => {
            clearTimeout(timer);
            if (!response || response.success !== true || !response.data) {
                const detail = response ? JSON.stringify(response) : "no response payload";
                reject(new Error(`Usage snapshot collection failed: ${detail}`));
                return;
            }

            resolve(response.data);
        }).catch((error) => {
            clearTimeout(timer);
            reject(error);
        });
    });
}

async function collectUsageFromTab(tabId) {
    try {
        console.log(`[Usage] 开始从 tab ${tabId} 采集 usage`);
        const snapshot = await requestUsageSnapshot(tabId);
        console.log("[Usage] 页面采集成功:", snapshot);
        console.log("[Usage] 页面采集结果(JSON):", JSON.stringify(snapshot));
        await postUsageSnapshot(snapshot);
    } catch (error) {
        console.warn("[Usage] 本轮采集或推送失败，等待下一轮:", error);
    } finally {
        cleanupUsageCollection();
    }
}

function openUsageTabAndCollect() {
    usageCollectionInProgress = true;
    console.log("[Usage] 当前空闲，准备打开 usage 页面");

    chrome.tabs.create({ url: GEMINI_USAGE_URL, active: false }, (newTab) => {
        if (chrome.runtime.lastError || !newTab || !newTab.id) {
            console.warn("[Usage] usage 页面打开失败", chrome.runtime.lastError);
            cleanupUsageCollection();
            return;
        }

        const tabId = newTab.id;
        let hasCollected = false;
        usageTabId = tabId;
        console.log(`[Usage] usage 页面已打开, tabId=${tabId}`);
        usageTimeoutId = setTimeout(() => {
            console.warn(`[Usage] usage 页面等待超时, tabId=${tabId}`);
            cleanupUsageCollection();
        }, GEMINI_USAGE_PAGE_TIMEOUT);

        const collectOnce = () => {
            if (hasCollected) return;
            hasCollected = true;
            collectUsageFromTab(tabId);
        };

        const onUsageTabReady = (updatedTabId, changeInfo) => {
            if (updatedTabId !== tabId || changeInfo.status !== "complete") return;
            console.log(`[Usage] usage 页面加载完成, tabId=${tabId}`);

            if (usageLoadListener === onUsageTabReady) {
                chrome.tabs.onUpdated.removeListener(onUsageTabReady);
                usageLoadListener = null;
            }

            collectOnce();
        };

        usageLoadListener = onUsageTabReady;
        chrome.tabs.onUpdated.addListener(onUsageTabReady);

        chrome.tabs.get(tabId, (tab) => {
            if (chrome.runtime.lastError || !tab || tab.id !== tabId) return;
            if (tab.status === "complete") {
                if (usageLoadListener === onUsageTabReady) {
                    chrome.tabs.onUpdated.removeListener(onUsageTabReady);
                    usageLoadListener = null;
                }
                collectOnce();
            }
        });
    });
}

function runUsageCollection() {
    console.log(`[Usage] 触发轮询检查, inProgress=${usageCollectionInProgress}, taskCount=${taskRegistry.size}`);
    if (usageCollectionInProgress) {
        console.log("[Usage] 已有采集进行中，跳过本轮");
        return;
    }
    if (taskRegistry.size > 0) {
        console.log("[Usage] 当前有任务执行中，跳过本轮");
        return;
    }

    openUsageTabAndCollect();
}

function startUsagePolling() {
    if (!ENABLE_USAGE_POLLING) {
        console.log("[Usage] 自动 usage 轮询已关闭");
        return;
    }

    if (usagePollingTimer) {
        clearInterval(usagePollingTimer);
    }

    console.log("[Usage] 启动 usage 轮询：Gemini 立即执行一次，之后每 5 分钟一次");
    runUsageCollection();
    usagePollingTimer = setInterval(() => runUsageCollection(), GEMINI_USAGE_INTERVAL_MS);
}

function isGeminiImageTask(task) {
    return task && task.action === "generate_image" && (task.source || "gemini") !== "chatgpt";
}

function clearPreloadRuntime() {
    if (preloadLoadListener) {
        chrome.tabs.onUpdated.removeListener(preloadLoadListener);
        preloadLoadListener = null;
    }
    if (preloadPrepareTimer) {
        clearTimeout(preloadPrepareTimer);
        preloadPrepareTimer = null;
    }
    if (preloadRestoreTimer) {
        clearTimeout(preloadRestoreTimer);
        preloadRestoreTimer = null;
    }
}

function clearPreloadState() {
    clearPreloadRuntime();
    preloadTabId = null;
    preloadState = "idle";
    preloadPrepareStarted = false;
    preloadReadyAt = 0;
    preloadHealthCheckFailures = 0;
    preloadHealthCheckInFlight = false;
}

function detachPreloadTab(nextState = "idle") {
    const tabId = preloadTabId;
    clearPreloadRuntime();
    preloadTabId = null;
    preloadState = nextState;
    preloadPrepareStarted = false;
    preloadReadyAt = 0;
    preloadHealthCheckFailures = 0;
    preloadHealthCheckInFlight = false;
    return tabId;
}

function isManagedPreloadTab(tabId) {
    return !!tabId && preloadTabId === tabId && (preloadState === "preparing" || preloadState === "ready");
}

function clearPreloadTab() {
    const tabId = preloadTabId;
    clearPreloadState();
    if (tabId) {
        chrome.tabs.remove(tabId, () => {
            if (chrome.runtime.lastError) {}
        });
    }
}

async function initializePreload() {
    if (DEBUG_STATUS) return;

    try {
        const response = await fetch(GEMINI_PRELOAD_RESULT_URL, {
            cache: "no-store",
            signal: AbortSignal.timeout(5000)
        });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        const result = await response.json();
        if (result === false || result === "false") {
            console.log("[Preload] 远端开关已关闭预加载");
            return;
        }
    } catch (error) {
        console.warn("[Preload] 无法读取远端开关，继续使用默认预加载设置:", error);
    }

    preloadEnabled = true;
    if (socket?.readyState === WebSocket.OPEN) {
        schedulePreloadRestore();
    }
}

function schedulePreloadRestore(delay = 500) {
    if (!preloadEnabled || preloadConsecutiveFailures >= PRELOAD_MAX_CONSECUTIVE_FAILURES) return;

    if (preloadRestoreTimer) {
        clearTimeout(preloadRestoreTimer);
    }
    preloadRestoreTimer = setTimeout(() => {
        preloadRestoreTimer = null;
        ensurePreloadTab();
    }, delay);
}

function handlePreloadFailure(reason, error) {
    preloadConsecutiveFailures += 1;
    console.warn(`⚠️ [Preload] ${reason} (${preloadConsecutiveFailures}/${PRELOAD_MAX_CONSECUTIVE_FAILURES})`, error || "");
    clearPreloadTab();

    if (preloadConsecutiveFailures >= PRELOAD_MAX_CONSECUTIVE_FAILURES) {
        console.warn("⛔ [Preload] 连续失败 3 次，已停止自动预加载；任务执行成功后将自动恢复。");
        return;
    }

    schedulePreloadRestore(3000);
}

function restorePreloadAfterTaskSuccess() {
    if (!preloadEnabled || preloadConsecutiveFailures === 0) return;

    preloadConsecutiveFailures = 0;
    console.log("✅ [Preload] 任务执行成功，已清零连续失败次数并恢复自动预加载");
    schedulePreloadRestore();
}

function canReusePreloadForTask(task) {
    if (!preloadEnabled) return false;

    return isGeminiImageTask(task) && preloadState === "ready" && !!preloadTabId;
}

function startPreloadPrepare(attemptId, attemptTabId, loadListener) {
    if (preloadAttemptId !== attemptId || preloadTabId !== attemptTabId || preloadState !== "preparing" || preloadPrepareStarted) return;
    preloadPrepareStarted = true;

    if (loadListener) {
        chrome.tabs.onUpdated.removeListener(loadListener);
        if (preloadLoadListener === loadListener) {
            preloadLoadListener = null;
        }
    }

    setTimeout(() => {
        if (preloadAttemptId !== attemptId || preloadTabId !== attemptTabId || preloadState !== "preparing") return;
        chrome.tabs.sendMessage(attemptTabId, { action: "prepare_gemini_image_preload" }).then((response) => {
            if (preloadAttemptId !== attemptId || preloadTabId !== attemptTabId || preloadState !== "preparing") return;
            if (response && response.success === true) {
                preloadConsecutiveFailures = 0;
                preloadState = "ready";
                preloadReadyAt = Date.now();
                preloadHealthCheckFailures = 0;
                preloadHealthCheckInFlight = false;
                if (preloadPrepareTimer) {
                    clearTimeout(preloadPrepareTimer);
                    preloadPrepareTimer = null;
                }
                console.log(`✅ [Preload] Gemini 预加载页已就绪: ${attemptTabId}`);
                return;
            }

            throw new Error(response && response.error ? response.error : "Preload content script did not confirm success");
        }).catch((err) => {
            if (preloadAttemptId !== attemptId || preloadTabId !== attemptTabId) return;
            handlePreloadFailure("预加载初始化失败", err);
        });
    }, 3000);
}

function ensurePreloadTab() {
    if (!preloadEnabled || preloadConsecutiveFailures >= PRELOAD_MAX_CONSECUTIVE_FAILURES) return;

    if (preloadState === "preparing" || preloadState === "ready") return;

    const attemptId = ++preloadAttemptId;
    preloadState = "preparing";
    preloadPrepareStarted = false;
    chrome.tabs.create({ url: "https://gemini.google.com/app", active: true }, (newTab) => {
        if (preloadAttemptId !== attemptId) {
            if (newTab && newTab.id) {
                chrome.tabs.remove(newTab.id, () => {
                    if (chrome.runtime.lastError) {}
                });
            }
            return;
        }

        if (chrome.runtime.lastError || !newTab || !newTab.id) {
            handlePreloadFailure("预加载页创建失败", chrome.runtime.lastError);
            return;
        }

        const attemptTabId = newTab.id;
        preloadTabId = attemptTabId;
        preloadPrepareTimer = setTimeout(() => {
            if (preloadAttemptId !== attemptId || preloadTabId !== attemptTabId || preloadState !== "preparing") return;
            handlePreloadFailure(`预加载准备超时: ${attemptTabId}`);
        }, PRELOAD_PREPARE_TIMEOUT);

        const loadListener = (updatedTabId, changeInfo) => {
            if (preloadAttemptId !== attemptId || preloadTabId !== attemptTabId || updatedTabId !== attemptTabId || changeInfo.status !== "complete") return;
            startPreloadPrepare(attemptId, attemptTabId, loadListener);
        };

        preloadLoadListener = loadListener;
        chrome.tabs.onUpdated.addListener(loadListener);

        chrome.tabs.get(attemptTabId, (tab) => {
            if (chrome.runtime.lastError || !tab || tab.id !== attemptTabId) return;
            if (tab.status === "complete") {
                startPreloadPrepare(attemptId, attemptTabId, loadListener);
            }
        });
    });
}


// ==========================================
// 1. WebSocket 模块 (保持原样)
// ==========================================
function connectWebSocket() {
    if (isConnecting) return;
    isConnecting = true;
    if (socket) { try { socket.close(); } catch(e) {} socket = null; }

    console.log(`🔌 [WS] 正在连接服务端...`);
    try { socket = new WebSocket(WS_URL); } catch (e) { retryConnect(); }

    socket.onopen = () => {
        console.log("✅ [WS] 连接成功");
        isConnecting = false;
        socket.send(JSON.stringify({ type: "login", msg: "I am ready" }));
        startHeartbeat();
        schedulePreloadRestore(500);
    };

    socket.onmessage = async (event) => {
        try {
            const msg = JSON.parse(event.data);
            if (msg.type === 'pong') return;
            if (msg.action === "generate_image") {
                await handleGenerateTask(msg);
            }else if (msg.action === "generate_text") {
                await handleGenerateTask(msg);
            }else if (msg.action === "generate_video") {
                await handleGenerateTask(msg);
            }else{
                const payload = {
                    status: "error",
                    task_id: msg.task_id, 
                    data: "", 
                    error: "没有定义的消息类型"
                };
                sendToPython(payload);
                closeTabAndCleanup(msg.task_id);
            }
    
        } catch (e) { console.error("解析消息失败", e); }
    };

    socket.onclose = () => {
        console.warn(`⚠️ [WS] 断开，重连中...`);
        cleanupConnection();
        isConnecting = false;
        retryConnect();
    };
    socket.onerror = () => {}; 
}

function retryConnect() {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWebSocket, 3000);
}

function startHeartbeat() {
    stopHeartbeat();
    heartbeatInterval = setInterval(() => {
        if (socket && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "ping" }));
    }, 20000);
}

function stopHeartbeat() {
    if (heartbeatInterval) clearInterval(heartbeatInterval);
}

function cleanupConnection() {
    stopHeartbeat();
    socket = null;
}

// Service Worker 保活
setInterval(() => chrome.runtime.getPlatformInfo(() => {}), 20000);
setInterval(monitorManagedTabs, TAB_HEALTH_CHECK_INTERVAL);

initializePreload();
connectWebSocket();
startUsagePolling();


// ==========================================
// 2. 核心：任务处理与 Tab 管理 (已修改)
// ==========================================

async function handleGenerateTask(task) {
    const taskId = task.task_id;
    const taskSource = task.source === "chatgpt" ? "chatgpt" : "gemini";
    const targetUrl = taskSource === "chatgpt" ? "https://chatgpt.com/" : "https://gemini.google.com/app";
    console.log(`🚀 [Task: ${taskId}] 收到新任务，准备分发到任务页...`);
    console.log(`🧭 [Task: ${taskId}] 来源: ${taskSource}, 目标页面: ${targetUrl}`);

    if (canReusePreloadForTask(task)) {
        const preloadTaskTabId = detachPreloadTab("in_use");
        if (preloadTaskTabId) {
            console.log(`♻️ [Task: ${taskId}] 复用预加载 Tab: ${preloadTaskTabId}`);
            registerTaskTabAndDispatch(task, preloadTaskTabId, false, true);
            return;
        }
    }

    if (preloadEnabled && preloadTabId) {
        console.log(`🧹 [Task: ${taskId}] 当前任务不复用预加载页，先关闭预加载 Tab`);
        clearPreloadTab();
    }

    openTaskTabAndDispatch(task, targetUrl);
}

function openTaskTabAndDispatch(task, targetUrl) {
    const taskId = task.task_id;

    chrome.tabs.create({ url: targetUrl, active: true }, (newTab) => {
        if (!newTab || !newTab.id) {
            sendToPython({ status: "error", task_id: taskId, error: "Tab 创建失败" });
            schedulePreloadRestore();
            return;
        }

        const tabId = newTab.id;
        console.log(`📌 [Task: ${taskId}] 绑定 Tab ID: ${tabId}`);
        registerTaskTabAndDispatch(task, tabId, true, false);
    });
}

function clearTaskRuntime(taskId) {
    const taskData = taskRegistry.get(taskId);
    if (!taskData) return null;

    if (taskData.download_timer) {
        clearTimeout(taskData.download_timer);
    }

    if (taskData.timeout_id) {
        clearTimeout(taskData.timeout_id);
    }

    taskRegistry.delete(taskId);
    return taskData;
}

function findTaskIdByTabId(tabId) {
    for (const [taskId, taskData] of taskRegistry.entries()) {
        if (taskData && taskData.tab_id === tabId) return taskId;
    }
    return null;
}

function getTaskTargetUrl(taskData) {
    return taskData && taskData.task_source === "chatgpt"
        ? "https://chatgpt.com/"
        : "https://gemini.google.com/app";
}

function recoverTaskAfterTabCrash(taskId, reason = "任务页面无响应") {
    const taskData = taskRegistry.get(taskId);
    if (!taskData || !taskData.original_task || taskData.recovering || taskData.execution_completed) {
        return false;
    }

    if (taskData.video_refresh) {
        if (taskData.video_refresh.resuming) return false;
        sendToPython({
            status: "error", task_id: taskId, action: taskData.task_action,
            source: taskData.task_source, data: "", error: "原视频对话恢复后失联，任务未重新提交"
        });
        closeTabAndCleanup(taskId);
        return false;
    }

    const currentRetryCount = Number(taskData.crash_retry_count || 0);
    if (currentRetryCount >= MAX_TASK_TAB_CRASH_RETRY) {
        console.error(`❌ [Task: ${taskId}] 页面连续崩溃，已达到恢复上限: ${reason}`);
        sendToPython({
            status: "error",
            task_id: taskId,
            action: taskData.task_action,
            source: taskData.task_source,
            data: "",
            error: `任务页面崩溃，自动恢复 ${MAX_TASK_TAB_CRASH_RETRY} 次后仍失败`
        });
        closeTabAndCleanup(taskId);
        return false;
    }

    taskData.recovering = true;
    const retryTask = {
        ...taskData.original_task,
        _tabCrashRetryCount: currentRetryCount + 1
    };
    const tabId = taskData.tab_id;
    const targetUrl = getTaskTargetUrl(taskData);

    console.warn(`↩️ [Task: ${taskId}] 检测到任务页崩溃或失联: ${reason}，重新开页执行 (${currentRetryCount + 1}/${MAX_TASK_TAB_CRASH_RETRY})`);
    clearTaskRuntime(taskId);

    const restart = () => {
        setTimeout(() => openTaskTabAndDispatch(retryTask, targetUrl), 1000);
    };

    if (tabId) {
        chrome.tabs.remove(tabId, () => {
            if (chrome.runtime.lastError) {}
            restart();
        });
    } else {
        restart();
    }

    return true;
}

function isCrashTabState(tab, changeInfo = {}) {
    const title = `${changeInfo.title || ""} ${tab && tab.title ? tab.title : ""}`;
    const crashTitle = /aw[, ]+snap|status_(?:breakpoint|access_violation)|页面.*崩溃|网页.*崩溃|糟糕/i.test(title);
    const unloaded = changeInfo.status === "unloaded" || (tab && tab.status === "unloaded");
    return crashTitle || unloaded || !!(tab && tab.discarded);
}

function checkTaskTabHealth(taskId, taskData) {
    if (!taskData || !taskData.tab_id || taskData.recovering || taskData.execution_completed || taskData.video_refresh?.resuming) return;
    if (!taskData.dispatched_at || Date.now() - taskData.dispatched_at < TAB_HEALTH_CHECK_GRACE) return;
    if (taskData.health_check_in_flight) return;

    const tabId = taskData.tab_id;
    taskData.health_check_in_flight = true;

    chrome.tabs.sendMessage(tabId, { action: "health_check" }).then((response) => {
        const current = taskRegistry.get(taskId);
        if (!current || current.tab_id !== tabId || current.video_refresh?.resuming) return;
        current.health_check_in_flight = false;

        if (response && response.success === true) {
            current.health_check_failures = 0;
            return;
        }

        current.health_check_failures = Number(current.health_check_failures || 0) + 1;
        if (current.health_check_failures >= TAB_HEALTH_MAX_FAILURES) {
            recoverTaskAfterTabCrash(taskId, "内容脚本心跳无有效响应");
        }
    }).catch((error) => {
        const current = taskRegistry.get(taskId);
        if (!current || current.tab_id !== tabId || current.video_refresh?.resuming) return;
        current.health_check_in_flight = false;
        current.health_check_failures = Number(current.health_check_failures || 0) + 1;
        console.warn(`⚠️ [Task: ${taskId}] 页面心跳失败 (${current.health_check_failures}/${TAB_HEALTH_MAX_FAILURES}):`, error && error.message ? error.message : error);
        if (current.health_check_failures >= TAB_HEALTH_MAX_FAILURES) {
            recoverTaskAfterTabCrash(taskId, "内容脚本连续无响应");
        }
    });
}

function checkPreloadTabHealth() {
    if (preloadState !== "ready" || !preloadTabId || preloadHealthCheckInFlight) return;
    if (!preloadReadyAt || Date.now() - preloadReadyAt < TAB_HEALTH_CHECK_GRACE) return;

    const tabId = preloadTabId;
    preloadHealthCheckInFlight = true;
    chrome.tabs.sendMessage(tabId, { action: "health_check" }).then((response) => {
        if (preloadTabId !== tabId || preloadState !== "ready") return;
        preloadHealthCheckInFlight = false;
        if (response && response.success === true) {
            preloadHealthCheckFailures = 0;
            return;
        }
        preloadHealthCheckFailures += 1;
        if (preloadHealthCheckFailures >= PRELOAD_HEALTH_MAX_FAILURES) {
            handlePreloadFailure(`预加载页心跳无响应: ${tabId}`);
        }
    }).catch((error) => {
        if (preloadTabId !== tabId || preloadState !== "ready") return;
        preloadHealthCheckInFlight = false;
        preloadHealthCheckFailures += 1;
        console.warn(`⚠️ [Preload] 预加载页心跳失败 (${preloadHealthCheckFailures}/${PRELOAD_HEALTH_MAX_FAILURES}):`, error && error.message ? error.message : error);
        if (preloadHealthCheckFailures >= PRELOAD_HEALTH_MAX_FAILURES) {
            handlePreloadFailure(`预加载页心跳失败: ${tabId}`, error);
        }
    });
}

function monitorManagedTabs() {
    checkPreloadTabHealth();
    for (const [taskId, taskData] of taskRegistry.entries()) {
        checkTaskTabHealth(taskId, taskData);
    }
}

function getRetryableTaskError(taskData, error) {
    if (!taskData || !error) return null;

    if (error === CONVERSATION_LOST_ERROR) {
        return CONVERSATION_LOST_ERROR;
    }

    if (taskData.task_source !== "chatgpt") {
        return null;
    }

    for (const retryableError of CHATGPT_RETRYABLE_ERRORS) {
        if (error === retryableError || error === `show-${retryableError}`) {
            return retryableError;
        }
    }

    return null;
}

function retryTaskAfterRecoverableError(taskId, error) {
    const taskData = taskRegistry.get(taskId);
    if (!taskData || !taskData.original_task) return false;

    const retryableError = getRetryableTaskError(taskData, error);
    if (!retryableError) return false;

    const currentRetryCount = Number(taskData.retry_count || 0);
    if (currentRetryCount >= MAX_CONVERSATION_LOST_RETRY) {
        return false;
    }

    const retryTask = {
        ...taskData.original_task,
        _conversationLostRetryCount: currentRetryCount + 1
    };
    const tabId = taskData.tab_id;

    console.warn(`↩️ [Task: ${taskId}] 检测到可重试错误"${retryableError}"，关闭当前窗口后立即重试 (${currentRetryCount + 1}/${MAX_CONVERSATION_LOST_RETRY})`);

    clearTaskRuntime(taskId);

    if (tabId) {
        chrome.tabs.remove(tabId, () => {
            if (chrome.runtime.lastError) {}
        });
    }

    setTimeout(() => {
        handleGenerateTask(retryTask);
    }, 0);

    return true;
}

function registerTaskTabAndDispatch(task, tabId, waitForLoad = true, isPreloadReuse = false) {
    const taskId = task.task_id;
    const taskSource = task.source === "chatgpt" ? "chatgpt" : "gemini";
    const timeoutDuration = task.action === "generate_video" ? 900000 : 360000;
    const timeoutId = setTimeout(() => {
        if (taskRegistry.has(taskId)) {
            console.error(`⏰ [Task: ${taskId}] 任务执行超时 (${timeoutDuration/60000}分钟)，强制关闭!`);
            const payload = { status: "error", task_id: taskId, action: task.action, data: "", error: "Content script 执行超时" };
            sendToPython(payload);
            closeTabAndCleanup(taskId);
        }
    }, timeoutDuration);

    taskRegistry.set(taskId, {
        tab_id: tabId,
        task_action: task.action,
        task_source: taskSource,
        original_task: task,
        retry_count: Number(task._conversationLostRetryCount || 0),
        crash_retry_count: Number(task._tabCrashRetryCount || 0),
        download_timer: null,
        is_waiting_download: true,
        dispatched_at: null,
        health_check_failures: 0,
        health_check_in_flight: false,
        recovering: false,
        execution_completed: false,
        deadline_at: Date.now() + timeoutDuration,
        timeout_id: timeoutId
    });

    const dispatchToTab = () => {
        console.log(`✅ [Task: ${taskId}] Tab 已就绪，发送执行指令...`);
        setTimeout(() => {
            const currentTaskData = taskRegistry.get(taskId);
            if (!currentTaskData || currentTaskData.tab_id !== tabId) return;
            currentTaskData.dispatched_at = Date.now();
            currentTaskData.health_check_failures = 0;
            currentTaskData.health_check_in_flight = false;

            chrome.tabs.sendMessage(tabId, {
                action: "type_and_send",
                is_continue: task.is_continue,
                text: task.prompt,
                image: task.image,
                task_id: taskId,
                task_action: task.action,
                task_model: task.model,
                targetRatio: task.targetRatio,
                ...(task.ratios ? { ratios: task.ratios } : {}),
                source: taskSource,
                chat_surface: task.chat_surface,
                use_preloaded_tab: isPreloadReuse
            }).catch(err => {
                if (!taskRegistry.has(taskId)) {
                    console.log(`ℹ️ [Task: ${taskId}] Content script 响应通道已关闭，但任务已结束，忽略通信失败误报`);
                    return;
                }

                if (taskRegistry.get(taskId)?.video_refresh) {
                    console.log("自动刷新关闭了旧通信通道，保留原视频任务");
                    return;
                }
                console.error(`❌ [Task: ${taskId}] 发送指令失败:`, err);
                recoverTaskAfterTabCrash(
                    taskId,
                    isPreloadReuse ? "预加载页内容脚本通信失败" : "新开任务页内容脚本通信失败"
                );
            });
        }, waitForLoad ? 3000 : 0);
    };

    if (!waitForLoad) {
        dispatchToTab();
        return;
    }

    const listener = (updatedTabId, changeInfo) => {
        if (updatedTabId === tabId && changeInfo.status === 'complete') {
            chrome.tabs.onUpdated.removeListener(listener);
            dispatchToTab();
        }
    };

    chrome.tabs.onUpdated.addListener(listener);

    chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError || !tab || tab.id !== tabId) return;
        if (tab.status === "complete") {
            chrome.tabs.onUpdated.removeListener(listener);
            dispatchToTab();
        }
    });
}

/**
 * 功能拆分 1: 发送结果给 Python
 */
function sendTaskResult(taskId, status, messageOrData, action, url_id) {
    console.log(`📡 [Task: ${taskId}] 发送结果: ${status}`);
    
    if (socket && socket.readyState === WebSocket.OPEN) {
        const payload = {
            task_id: taskId,
            status: status,
            action: action // 增加 action 字段
        };
        
        // 增加 url_id 字段 (如果有)
        if (url_id) {
            payload.url_id = url_id;
        }
        
        if (status === 'success') {
            // 简单判断是文件路径还是HTML数据
            if (messageOrData && typeof messageOrData === 'string' && messageOrData.length < 300 && messageOrData.includes('.')) {
                 payload.file_path = messageOrData; 
            } else {
                 payload.data = messageOrData;
            }
        } else {
            payload.error = messageOrData;
        }

        socket.send(JSON.stringify(payload));
    }
}

/**
 * 功能拆分 2: 关闭 Tab 和清理资源
 */
function closeTabAndCleanup(taskId) {
    const taskData = clearTaskRuntime(taskId);
    if (!taskData) return; 

    console.log(`🧹 [Task: ${taskId}] 清理资源并关闭 Tab`);

    // 2. 关闭 Tab
    if (taskData.tab_id) {
        chrome.tabs.remove(taskData.tab_id, () => {
             if (chrome.runtime.lastError) {}
        });
    }

    // 3. 恢复预加载页
    schedulePreloadRestore();
}


// ==========================================
// 3. 消息监听 (包含 新逻辑 + 原有辅助逻辑)
// ==========================================
function getGeminiConversationPath(url) {
    try {
        const page = new URL(url);
        return page.origin === "https://gemini.google.com" && /^\/app\/[a-z0-9]+\/?$/i.test(page.pathname)
            ? page.pathname : null;
    } catch {
        return null;
    }
}

const localGeminiVideoRefreshes = new Map();

function refreshGeminiVideoReply(taskId, taskData, conversationUrl, turnId) {
    const tabId = taskData.tab_id;
    const path = getGeminiConversationPath(conversationUrl);
    const refresh = { resuming: true, conversationUrl };
    taskData.video_refresh = refresh;
    const isCurrent = () => (taskData.localTest ? localGeminiVideoRefreshes.get(tabId) : taskRegistry.get(taskId)) === taskData &&
        taskData.video_refresh === refresh && !taskData.execution_completed;
    const finish = () => {
        clearTimeout(loadTimeout);
        chrome.tabs.onUpdated.removeListener(onTabUpdated);
        refresh.resuming = false;
        if (taskData.localTest && localGeminiVideoRefreshes.get(tabId) === taskData) localGeminiVideoRefreshes.delete(tabId);
    };
    const fail = (error) => {
        const current = isCurrent();
        finish();
        if (!current) return;
        if (taskData.localTest) {
            console.warn(error);
            return;
        }
        sendToPython({ status: "error", task_id: taskId, action: taskData.task_action,
            source: taskData.task_source, data: "", error });
        closeTabAndCleanup(taskId);
    };
    const connect = async (tries = 0) => {
        if (!isCurrent()) {
            finish();
            return;
        }

        const remainingMs = taskData.deadline_at - Date.now();
        if (remainingMs <= 0) {
            finish();
            return;
        }
        try {
            const response = await chrome.tabs.sendMessage(tabId, {
                action: "resume_gemini_video_reply", task_id: taskId, path, turnId, remainingMs, localTest: taskData.localTest
            });
            if (!response?.success) throw new Error("内容脚本尚未就绪");
            const current = isCurrent();
            finish();
            if (!current) return;
            taskData.dispatched_at = Date.now();
            taskData.health_check_failures = 0;
            console.log("已接回原视频任务，继续等待结果");
        } catch {
            if (tries < 14) setTimeout(() => connect(tries + 1), 1000);
            else fail("刷新后未能接回原视频任务");
        }
    };

    let sawLoading = false;
    let returnedToConversation = false;

    const returnToConversation = () => {
        if (!isCurrent()) {
            finish();
            return;
        }
        if (returnedToConversation) {
            fail("刷新后未回到原视频对话");
            return;
        }
        returnedToConversation = true;
        sawLoading = false;
        chrome.tabs.update(tabId, { url: conversationUrl }, () => {
            if (chrome.runtime.lastError) fail("无法打开原视频对话");
        });
    };

    function onTabUpdated(updatedTabId, info, tab) {
        if (updatedTabId !== tabId) return;
        if (!isCurrent()) {
            finish();
            return;
        }
        if (info.status === "loading") sawLoading = true;
        if (info.status !== "complete" || !sawLoading) return;
        if (getGeminiConversationPath(tab?.url) !== path) {
            returnToConversation();
            return;
        }
        clearTimeout(loadTimeout);
        chrome.tabs.onUpdated.removeListener(onTabUpdated);
        void connect();
    }

    const loadTimeout = setTimeout(() => fail("等待原视频对话加载超时"), 30000);
    chrome.tabs.onUpdated.addListener(onTabUpdated);
    taskData.health_check_in_flight = false;
    chrome.tabs.get(tabId, tab => {
        if (!isCurrent()) {
            finish();
            return;
        }
        if (chrome.runtime.lastError || !tab) {
            fail("原视频任务标签页已不可用");
            return;
        }
        if (getGeminiConversationPath(tab.url) !== path) {
            returnToConversation();
            return;
        }
        chrome.tabs.reload(tabId, {}, () => {
            if (chrome.runtime.lastError) returnToConversation();
        });
    });
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "refresh_gemini_video_reply") {
        const conversationUrl = [sender.tab?.url, sender.url].find(url => {
            const path = getGeminiConversationPath(url);
            return path && path === request.path;
        });
        const tabId = sender.tab?.id;
        if (!conversationUrl || typeof request.turnId !== "string" || !request.turnId ||
            sender.frameId !== 0 || !Number.isInteger(tabId)) {
            sendResponse({ success: false });
            return false;
        }

        if (request.localTest === true && request.task_id === 0) {
            const deadlineAt = Math.min(request.deadlineAt, Date.now() + 900000);
            if (findTaskIdByTabId(tabId) != null || localGeminiVideoRefreshes.has(tabId) || !(deadlineAt - Date.now() > 30000)) {
                sendResponse({ success: false });
                return false;
            }

            const test = { tab_id: tabId, localTest: true, deadline_at: deadlineAt };
            localGeminiVideoRefreshes.set(tabId, test);
            sendResponse({ success: true });
            refreshGeminiVideoReply(0, test, conversationUrl, request.turnId);
            return false;
        }

        const taskData = taskRegistry.get(request.task_id);
        if (!taskData || taskData.tab_id !== tabId ||
            taskData.task_source !== "gemini" || taskData.task_action !== "generate_video" ||
            taskData.execution_completed || taskData.recovering || taskData.video_refresh ||
            taskData.deadline_at - Date.now() <= 30000) {
            sendResponse({ success: false });
            return false;
        }

        console.log("视频回复持续空白，自动刷新原对话");
        sendResponse({ success: true });
        refreshGeminiVideoReply(request.task_id, taskData, conversationUrl, request.turnId);
        return false;
    }

    if (request.action === "run_chatgpt_work_check") {
        runChatgptWorkCheck().then((result) => {
            sendResponse(result);
        }).catch((error) => {
            sendResponse({ success: false, error: error && error.message ? error.message : String(error) });
        });
        return true;
    }

    
    // ------------------------------------------------
    // A. 准备下载 (Content Script 点击下载按钮前触发)
    // ------------------------------------------------
    if (request.action === "prepare_intercept") {
        const taskId = request.task_id;
        const taskData = taskRegistry.get(taskId);

        if (taskData) {
            console.log(`🎣 [Task: ${taskId}] 收到下载预警，启动超时监控...`);
            
            taskData.is_waiting_download = true;
            currentPendingDownloadTask = taskId; 
            
            // 视频也使用 15 分钟下载监控时长
            const task_action = request.task_action;
            const timeoutDuration = task_action === "generate_video" ? 900000 : 180000;

            // 设置超时销毁
            taskData.download_timer = setTimeout(() => {
                console.error(`⏰ [Task: ${taskId}] 下载超时 (${timeoutDuration/60000}分钟)，强制关闭!`);
                // --- 修改点 2: 拆分调用 ---
            if (socket && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ 
                    type: "download_complete",
                    task_id: taskId, 
                    action: taskData.task_action, // 从任务注册表中取出 action 发送
                    file_path: '' 
                }));
            }

                closeTabAndCleanup(taskId);
            }, timeoutDuration); 

            taskRegistry.set(taskId, taskData);
        }
        
        sendResponse({ success: true });
        return false;
    }

    // ------------------------------------------------
    // B. 任务基本完成 (Content Script 流程走完)
    // ------------------------------------------------
    if (request.action === "task_completed") {
        const { task_id, data, error, task_action, url_id ,message } = request;
      
        const taskData = taskRegistry.get(task_id);

        if (!taskData) {
            sendResponse({ success: true }); 
            return;
        }

        // 内容脚本已经完成执行；停止页面心跳恢复，避免等待下载期间重复生成。
        taskData.execution_completed = true;
        taskData.health_check_in_flight = false;

        

        if (error) {
            if (retryTaskAfterRecoverableError(task_id, error)) {
                sendResponse({ success: true });
                return;
            }

            console.log(`❌ 任务 [${task_id}] 执行出错了，全部流程结束，回传 Python`);
            const payload = {
                status: "error",
                task_id: task_id, 
                action: task_action, // 加上 action
                source: taskData.task_source || "gemini",
                data: data || "", 
                error: error || null,
                message: message || null
            };
            if(url_id) payload.url_id = url_id;
            sendToPython(payload);
            closeTabAndCleanup(task_id);
        } else {
            // 成功分支
            restorePreloadAfterTaskSuccess();
            console.log(`🎉 任务 [${task_id}] (${task_action}) 在页面执行成功，回传 Python`);
            const payload = {
                status: "success",
                task_id: task_id, 
                action: task_action, // 加上 action
                source: taskData.task_source || "gemini",
                data: data || "", 
                error: null,
                message: message || null
            };
            if(url_id) payload.url_id = url_id;
            sendToPython(payload);
            
            // 文本任务没有后续的下载动作，直接清理
            if (task_action === "generate_text") {
                console.log(`🧹 [Task: ${task_id}] 文本任务无需等待下载，立即清理资源并关闭 Tab`);
                closeTabAndCleanup(task_id);
            } else if (taskData.task_source === "chatgpt") {
                console.log(`🧹 [Task: ${task_id}] ChatGPT 图片任务已直接回传 base64，立即清理资源并关闭 Tab`);
                closeTabAndCleanup(task_id);
            } else {
                console.log(`⏳ [Task: ${task_id}] 等待图片下载完成...`);
            }
        }
        sendResponse({ success: true });
    }

    // ------------------------------------------------
    // C. 辅助：新开 Tab 下载图片 (恢复原有逻辑)
    // ------------------------------------------------
    if (request.action === "downloadImageViaTab" || request.action === "downloadImageDirect") {
        const targetUrl = request.url;
        console.log("🚀 [Background] 准备打开辅助 Tab 下载:", targetUrl);

        chrome.tabs.create({ url: targetUrl, active: false }, (newTab) => {
            if (newTab && newTab.id) {
                // 保存回调，等待 image_grabber.js 发回数据
                pendingRequests.set(newTab.id, sendResponse);
            } else {
                sendResponse({ success: false, error: "Tab create failed" });
            }
        });
        return true; // 保持异步等待
    }

    // ------------------------------------------------
    // D. 辅助：图片数据回传 (恢复原有逻辑)
    // ------------------------------------------------
    if (request.action === "imageCaptured") {
        const { data, error } = request;
        const tabId = sender.tab ? sender.tab.id : null;

        if (tabId && pendingRequests.has(tabId)) {
            const originalSendResponse = pendingRequests.get(tabId);
            if (error) {
                originalSendResponse({ success: false, error });
            } else {
                originalSendResponse({ success: true, data });
            }
            pendingRequests.delete(tabId);
            chrome.tabs.remove(tabId); // 这里的 remove 是关闭辅助 Tab，不影响主任务
        }
    }
});

chrome.tabs.onRemoved.addListener((tabId) => {
    if (isManagedPreloadTab(tabId)) {
        handlePreloadFailure(`预加载页被关闭或崩溃退出: ${tabId}`);
    }

    const taskId = findTaskIdByTabId(tabId);
    if (taskId) {
        recoverTaskAfterTabCrash(taskId, "任务标签被关闭或崩溃退出");
    }

    if (usageTabId && tabId === usageTabId) {
        clearUsageRuntime();
        usageCollectionInProgress = false;
        usageTabId = null;
    }

    if (chatgptWorkCheckTabId && tabId === chatgptWorkCheckTabId) {
        clearChatgptWorkCheckRuntime();
        chatgptWorkCheckInProgress = false;
        chatgptWorkCheckTabId = null;
    }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    captureAuthCallbackUrl(changeInfo.url);

    if (isCrashTabState(tab, changeInfo)) {
        if (isManagedPreloadTab(tabId)) {
            handlePreloadFailure(`检测到预加载页崩溃: ${tabId}`);
            return;
        }

        const taskId = findTaskIdByTabId(tabId);
        if (taskId) {
            recoverTaskAfterTabCrash(taskId, `检测到 Chrome 崩溃页: ${tab && tab.title ? tab.title : changeInfo.status || "unknown"}`);
            return;
        }
    }

    if (!isManagedPreloadTab(tabId) || preloadState !== "ready") return;
    if (!changeInfo.url && changeInfo.status !== "loading") return;

    handlePreloadFailure(`预加载页状态失效: ${tabId}`);
});


// ==========================================
// 4. 下载管理器 (已修改)
// ==========================================

// 监听下载创建，绑定 DownloadID <-> TaskID
chrome.downloads.onCreated.addListener((item) => {
    if (currentPendingDownloadTask) {
        console.log(`📥 [Download] ID:${item.id} 归属于 Task:${currentPendingDownloadTask}`);
        downloadIdMap.set(item.id, currentPendingDownloadTask);
        currentPendingDownloadTask = null; 
    }else {
        console.log(`📥 [Download] 监听到其他下载任务`);
    }
});

// 监听下载状态变化
chrome.downloads.onChanged.addListener((delta) => {
    const downloadId = delta.id;
    const taskId = downloadIdMap.get(downloadId);

    // if (!taskId) return; 

    // 1. 下载完成
    if (delta.state && delta.state.current === 'complete') {
        console.log(`✅ [Task: ${taskId}] 下载完成!`);
        
        chrome.downloads.search({ id: downloadId }, (results) => {
            const filePath = (results && results[0]) ? results[0].filename : "unknown_file";
            // --- 修改点 5: 拆分调用 (下载成功) ---
            if (!taskId) {
                console.log(`其他任务下载完成，忽略`);
                console.log(`📂 文件路径: ${filePath}`);
            } else{
                const taskData = taskRegistry.get(taskId) || {}; // 取出 taskData 拿 action
                console.log(`📂 文件路径: ${filePath}`);
                if (socket && socket.readyState === WebSocket.OPEN) {
                socket.send(
                    JSON.stringify({
                    type: "download_complete",
                    task_id: taskId,
                    action: taskData.task_action, // 从注册表获取 action 传给 Python
                    file_path: filePath,
                    })
                );
                }
                closeTabAndCleanup(taskId);

                downloadIdMap.delete(downloadId);
            }

           
        });
    }

    // 2. 下载中断/失败
    else if (delta.state && delta.state.current === 'interrupted') {
        console.warn(`❌ [Task: ${taskId}] 下载中断!`);
        // --- 修改点 6: 拆分调用 (下载失败) ---
        if (!taskId) {
            // ... (无关的可以不管)
        } else {
            const taskData = taskRegistry.get(taskId) || {};
            if (socket && socket.readyState === WebSocket.OPEN) {
                socket.send(
                    JSON.stringify({
                         type: "download_complete",
                         task_id: taskId,
                         action: taskData.task_action,
                         file_path: "",
                        })
                    );
            }
            closeTabAndCleanup(taskId);
            downloadIdMap.delete(downloadId);
        }
       
    }
});

// 辅助：发送数据回 Python (这个保留用于 handleGenerateTask 里的简单错误回传，或者也可以统一用 sendTaskResult)
function sendToPython(data) {
    if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(data));
    }
}
