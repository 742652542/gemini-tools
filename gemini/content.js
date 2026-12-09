

console.log("🤖 [Gemini Bot] Content Script Loaded (Final Version)");

// ==========================================
// 1. 初始化：注入 injected.js
// ==========================================
const s = document.createElement('script');
s.src = chrome.runtime.getURL('injected.js');
s.onload = function() { this.remove(); };
(document.head || document.documentElement).appendChild(s);


// ==========================================
// 2. 核心：流程控制函数
// ==========================================

/**
 * 在派发粘贴事件前开始计时，等待当前附件的上传确认。
 */
function waitForUploadSuccess(dispatchPaste, { timeoutMs = 600000, acceptDisclaimer = true } = {}) {
    const usesNewComposer = Boolean(document.querySelector('[data-chat-composer-dock] [data-test-id="prompt-input"]'));

    return new Promise((resolve, reject) => {
        const startedAt = performance.now();
        const cleanup = () => {
            clearTimeout(timer);
            clearInterval(agreeTimer);
            window.removeEventListener('GEMINI_UPLOAD_FINALIZED', onFinalized);
            window.removeEventListener('GEMINI_UPLOAD_COMPLETE', onLegacyComplete);
        };
        const finish = result => {
            cleanup();
            resolve({ ...result, elapsedMs: Math.round(performance.now() - startedAt) });
        };
        const onFinalized = event => finish({
            status: 'confirmed',
            httpStatus: event.detail.status,
            source: event.detail.transport
        });
        const onLegacyComplete = () => finish({ status: 'confirmed', source: '旧版上传事件' });

        window.addEventListener('GEMINI_UPLOAD_FINALIZED', onFinalized);
        if (!usesNewComposer) window.addEventListener('GEMINI_UPLOAD_COMPLETE', onLegacyComplete);
        const timer = setTimeout(() => finish({ status: 'timeout' }), timeoutMs);
        let clickedAgreement;
        const agreeTimer = acceptDisclaimer ? setInterval(() => {
            const button = document.querySelector('button[aria-label="同意（关闭对话框并同意免责声明）"]');
            if (button && button !== clickedAgreement) {
                clickedAgreement = button;
                button.click();
                console.log("点击了同意按钮");
            }
        }, 1000) : undefined;

        try {
            console.log("⏳ [2/5] 开始监听当前附件的上传响应...");
            dispatchPaste();
        } catch (error) {
            cleanup();
            reject(error);
        }
    });
}


/**
 * 通用判断视频生成状态：不依赖具体错误文案。
 * 成功以视频产物为准；页面已空闲且只有最终文本回复时，视为未产出视频。
 */
function inspectVideoState(startTime) {
    const responseBlocks = document.querySelectorAll('message-content');
    if (responseBlocks.length === 0) return { status: 'pending' };

    const lastBlock = responseBlocks[responseBlocks.length - 1];
    const rawText = lastBlock.textContent || "";
    const textContent = rawText.toLowerCase().trim();
    const compactTextContent = textContent.replace(/\s+/g, '');

    const downloadBtn = lastBlock.querySelector('button[aria-label="下载视频"]') ||
                        lastBlock.querySelector('button[aria-label="Download video"]');
    const videoEl = lastBlock.querySelector('video');

    const isDownloadReady = downloadBtn &&
        !downloadBtn.disabled &&
        downloadBtn.getAttribute('aria-disabled') !== 'true' &&
        !downloadBtn.closest('[aria-disabled="true"]');

    if (isDownloadReady || (getVideoSource(videoEl) && findReplyMenuTrigger(lastBlock))) {
        return { status: 'success', data: rawText, replyKey: lastBlock };
    }

    if (downloadBtn || videoEl) {
        return { status: 'pending' };
    }

    const stopBtn = document.querySelector('button[aria-label="Stop generating"]') ||
                    document.querySelector('button[aria-label="停止生成"]');

    const isGenerating = stopBtn ||
        textContent.includes("正在生成视频") ||
        textContent.includes("您的视频已准备") ||
        textContent.includes("你的视频已准备") ||
        textContent.includes("视频已准备就绪") ||
        textContent.includes("your video is ready") ||
        textContent.includes("generating your video") ||
        textContent.includes("请稍后回来查看") ||
        textContent.includes("check back later") ||
        compactTextContent.includes("yourvideoisready") ||
        textContent.includes("video_placeholder");

    if (isGenerating) {
        return { status: 'pending' };
    }

    const sendBtn = findGeminiSendButton() ||
                    document.querySelector('button[aria-label*="麦克风"]') ||
                    document.querySelector('button[aria-label*="microphone" i]') ||
                    document.querySelector('button[aria-label*="语音输入"]') ||
                    document.querySelector('button[aria-label*="voice input" i]') ||
                    document.querySelector('button[aria-label^="dictate" i]');

    const hasFinalText = rawText.trim().length > 0;
    const enoughTimePassed = Date.now() - startTime > 3000;

    if (hasFinalText && sendBtn && enoughTimePassed) {
        return { status: 'error', data: rawText };
    }

    return { status: 'pending' };
}

function getModernVideoReplyKey(block) {
    return block.querySelector('[data-model-response-turn-id]')?.getAttribute('data-model-response-turn-id') || block;
}

function getVideoSource(video) {
    return video?.currentSrc || video?.getAttribute('src') || video?.querySelector('source[src]')?.getAttribute('src');
}

function findModernVideoDownloadButton(block) {
    if (block?.getAttribute('data-turn-status') !== 'settled') return null;
    if (!getVideoSource(block.querySelector('video'))) return null;

    const button = block.querySelector('button[data-test-id="download-button"][aria-label="下载视频"], ' +
        'button[data-test-id="download-button"][aria-label="Download video" i]') ||
        block.querySelector('button[aria-label="下载视频"], button[aria-label="Download video" i]');
    return button && !button.matches(':disabled') &&
        !button.closest('[aria-disabled="true"], [hidden], [inert]') ? button : null;
}

function inspectModernVideoState(startTime, previousReplyKeys, turnId) {
    const block = turnId
        ? document.getElementById(turnId)?.querySelector(GEMINI_MODERN_RESPONSE_SELECTOR)
        : getModernReplyBlocks().reverse().find(reply => !previousReplyKeys.has(getModernVideoReplyKey(reply)));
    if (block?.getAttribute('data-turn-status') !== 'settled') return { status: 'pending' };

    const text = getReplyBlockText(block);
    if (findModernVideoDownloadButton(block) || (getVideoSource(block.querySelector('video')) && findReplyMenuTrigger(block))) {
        return { status: 'success', data: text, replyKey: getModernVideoReplyKey(block) };
    }
    if (block.querySelector('video') || Date.now() - startTime <= 3000) return { status: 'pending' };

    const stillPreparing = /正在生成视频|视频已准备|稍后回来查看|generating your video|your video is ready|check back later|video_placeholder/i;
    return text && !stillPreparing.test(text) ? { status: 'error', data: text } : { status: 'pending' };
}

const activeVideoReplyTasks = new Set();
const VIDEO_BLANK_REFRESH_DELAY_MS = 10 * 60 * 1000;

function getLatestGeminiVideoTurn() {
    const turn = document.querySelector('[data-testid="latest-turn-exchange"][id]');
    return turn?.querySelector('[data-test-id="user-query"]') ? turn : null;
}

function watchForBlankVideoReply(taskId, previousTurnId, localTest) {
    const deadlineAt = Date.now() + 900000;
    let blankSince = null;
    let blankTurnId;
    let refreshRequested = false;

    return () => {
        const turn = getLatestGeminiVideoTurn();
        const path = window.location.pathname;
        const isGenerating = document.querySelector('button[aria-label="Stop generating"], button[aria-label="停止生成"]');
        if (!turn || turn.id === previousTurnId || !/^\/app\/[a-z0-9]+\/?$/i.test(path) ||
            turn.querySelector(GEMINI_MODERN_RESPONSE_SELECTOR) || isGenerating) {
            blankSince = null;
            return;
        }

        if (blankTurnId !== turn.id) blankSince = null;
        blankTurnId = turn.id;
        blankSince ??= Date.now();
        if (refreshRequested || Date.now() - blankSince < VIDEO_BLANK_REFRESH_DELAY_MS) return;

        refreshRequested = true;
        chrome.runtime.sendMessage({
            action: 'refresh_gemini_video_reply', task_id: taskId, path, turnId: turn.id, localTest, deadlineAt
        }).catch(() => {});
    };
}

/**
 * 专门用于等待视频生成完成的函数
 * 因为视频生成需要 5-10 分钟，不能用简单的"停止生成"按钮判定
 */
function waitForVideoReady(timeoutMs = 900000, previousReplyKeys, { turnId, checkBlankReply } = {}) { // 默认 15 分钟
    return new Promise((resolve) => {
        console.log(`⏳ [3/5] 开始持续监控视频生成状态 (最长等待 ${timeoutMs/60000} 分钟)...`);

        const startTime = Date.now();
        let settled = false;
        let lastLoggedStatus = "";
        const clearWellbeingNotice = createWellbeingNoticeDismissal();
        let clearingWellbeingNotice = false;

        const finish = (result) => {
            if (settled) return;
            settled = true;
            observer.disconnect();
            clearTimeout(timer);
            clearInterval(interval);
            resolve(result);
        };

        const check = () => {
            const result = previousReplyKeys
                ? inspectModernVideoState(startTime, previousReplyKeys, turnId)
                : inspectVideoState(startTime);

            if (result.status === 'success') {
                console.log("✅ 视频生成完毕！");
                finish(result);
                return;
            }

            if (result.status === 'error') {
                console.warn(`❌ 视频生成未产出视频: ${(result.data || "").substring(0, 100)}...`);
                finish(result);
                return;
            }

            if (!clearingWellbeingNotice &&
                isDownloadNoticeVisible(document.querySelector(WELLBEING_NOTICE_DISMISS_SELECTOR))) {
                clearingWellbeingNotice = true;
                void clearWellbeingNotice().catch(error => console.warn("无法关闭休息提示:", error))
                    .finally(() => { clearingWellbeingNotice = false; });
            }
            checkBlankReply?.();
            if (lastLoggedStatus !== "pending") {
                console.log("🔄 视频任务仍在等待或生成中...");
                lastLoggedStatus = "pending";
            }
        };

        const observer = new MutationObserver(check);

        observer.observe(document.body, { childList: true, subtree: true, characterData: true });

        const interval = setInterval(check, 1000);

        const timer = setTimeout(() => {
            console.error(`⚠️ 视频监控超时 (${timeoutMs/60000}分钟)`);
            finish({ status: 'timeout', data: '等待超时' });
        }, timeoutMs);

        check();
    });
}

/**
 * 等待回答生成完成 (监听 DOM 按钮 - 适用于文本和图片)
 */
function waitForReplyComplete(timeoutMs = 240000, previousImageReplies) {
    return new Promise((resolve) => {
        console.log("⏳ [3/5] 监听回答生成中...");
        
        // 标记开始时间
        const startTime = Date.now();

        const observer = new MutationObserver(() => {
            if (completeTextOnlyImageReply()) return;
        
            // 生成中的按钮
            const generateBtn = document.querySelector('button[aria-label="Stop generating"]') || 
                document.querySelector('button[aria-label="停止生成"]');    

            if(!generateBtn && (Date.now() - startTime > 3000)){
                let isComplete = false;
                // 查找可以判断为完成的按钮
                const sendBtn = findGeminiSendButton() ||
                                document.querySelector('button[aria-label*="麦克风"]') ||
                                document.querySelector('button[aria-label*="microphone" i]') ||
                                document.querySelector('button[aria-label*="语音输入"]') ||
                                document.querySelector('button[aria-label*="voice input" i]') ||
                                document.querySelector('button[aria-label^="dictate" i]');
                if (sendBtn) {
                    isComplete = true;
                }else{
                    //保底查找一下下载按钮
                    const responseBlocks = document.querySelectorAll('message-content');
                    const lastBlock = responseBlocks[responseBlocks.length - 1];
                    const imageDownloadBtn = findImageDownloadButton(lastBlock);
        
                    const isImageDownloadReady = imageDownloadBtn &&
                        !imageDownloadBtn.disabled &&
                        imageDownloadBtn.getAttribute('aria-disabled') !== 'true' &&
                        !imageDownloadBtn.closest('[aria-disabled="true"]');
                        
                    const hasNewImageMenu = previousImageReplies && lastBlock &&
                        !previousImageReplies.has(lastBlock) && (findImageOverflowTrigger(lastBlock) ||
                            (getReplyBlockImages(lastBlock).length > 0 && findReplyMenuTrigger(lastBlock)));
                    if (isImageDownloadReady || hasNewImageMenu) {
                        isComplete = true
                    }
                }
                if (isComplete) {
                    const responses = document.querySelectorAll('message-content');
                    if (responses.length > 0) {
                        observer.disconnect();
                        clearTimeout(timer);
                        resolve(true);
                    }else{
                        const container = document.querySelectorAll("response-container");
                        if (container.length == 0) {
                            console.warn("⚠️ 没有生成内容");
                            observer.disconnect();
                            clearTimeout(timer);
                            resolve(true);
                        }else{
                            console.log("✅ 生成失败");
                        }
                    }
                }
            }else{
                console.log('还在生成中，继续等待。')
            } 
        });

        observer.observe(document.body, { childList: true, subtree: true });

        const timer = setTimeout(() => {
            observer.disconnect();
            console.warn("⚠️ 等待回答超时");
            resolve(false);
        }, timeoutMs);

        function completeTextOnlyImageReply() {
            if (!previousImageReplies) return false;
            const latest = getImageReplyBlocks().at(-1);
            if (!latest || previousImageReplies.has(latest) || !isGeminiTextOnlyImageReply(latest)) return false;
            observer.disconnect();
            clearTimeout(timer);
            resolve(true);
            return true;
        }

        completeTextOnlyImageReply();
    });
}


// ==========================================
// 3. 核心：数据处理 (Canvas 缓存直读版)
// ==========================================

// Base64 -> File (保持不变)
function base64ToFile(base64Data, filename, mimeType) {
    if (base64Data.includes(',')) base64Data = base64Data.split(',')[1];
    const byteCharacters = atob(base64Data);
    const byteArrays = [];
    for (let offset = 0; offset < byteCharacters.length; offset += 512) {
        const slice = byteCharacters.slice(offset, offset + 512);
        const byteNumbers = new Array(slice.length);
        for (let i = 0; i < slice.length; i++) { byteNumbers[i] = slice.charCodeAt(i); }
        byteArrays.push(new Uint8Array(byteNumbers));
    }
    return new File([new Blob(byteArrays, { type: mimeType })], filename, { type: mimeType });
}

/**
 * 辅助：从 img 标签获取最高清的 URL
 */
function getHighestResUrl(img) {
    if (img.srcset) {
        const sources = img.srcset.split(',').map(str => {
            const [url, widthDesc] = str.trim().split(/\s+/);
            const width = widthDesc ? parseInt(widthDesc.replace('w', '')) : 0;
            return { url, width };
        });
        sources.sort((a, b) => b.width - a.width);
        if (sources.length > 0) return sources[0].url;
    }
    return img.src || img.getAttribute('data-src');
}

/**
 * 核心魔法：将图片转换为 Canvas 并导出 Base64
 * 这会利用浏览器缓存，避免网络请求，且绕过 CORS 凭证问题
 */
function convertImgToCanvasBase64(url) {
    return new Promise((resolve) => {
        const img = new Image();
        // 关键1：开启跨域匿名模式。Google 图片服务器允许匿名访问，且 header 为 *
        // 这样设置后，Canvas 就不会被污染（Tainted）
        img.crossOrigin = "anonymous"; 
        
        img.onload = () => {
            try {
                const canvas = document.createElement('canvas');
                canvas.width = img.naturalWidth;
                canvas.height = img.naturalHeight;
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0);
                // 导出数据
                const dataURL = canvas.toDataURL('image/png');
                resolve(dataURL);
            } catch (err) {
                console.warn("⚠️ Canvas 导出失败 (CORS 依然受限):", err);
                resolve(null);
            }
        };

        img.onerror = () => {
            console.warn("⚠️ 匿名加载图片失败:", url);
            resolve(null);
        };

        // 关键2：赋值 URL 触发加载 (通常会命中浏览器缓存)
        img.src = url;
        
        // 超时保护
        setTimeout(() => resolve(null), 3000);
    });
}

async function imageUrlToBase64(url) {
    const maxRetries = 15;
    const intervalMs = 2000;

    if (!url) return null;
    if (url.startsWith("data:")) return { status: "success", data: url };

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        const result = await new Promise(async (resolve) => {
            // --- 核心修复：处理 blob: URL ---
            // 特别说明只兼容blob:https://gemini.google.com/，其他的参考之前的
            if (url.startsWith("blob:https://gemini.google.com/")) {
                try {
                    console.log(`📦 [Content] 检测到 Blob URL，正在本地转换... (第 ${attempt}/${maxRetries} 次尝试)`);
                    const response = await fetch(url);
                    const blob = await response.blob();
                    const reader = new FileReader();
                    reader.onloadend = () => resolve(reader.result);
                    reader.onerror = () => {
                        console.error("❌ [Content] FileReader 转换失败");
                        resolve(null);
                    };
                    reader.readAsDataURL(blob);
                    return;
                } catch (err) {
                    console.error("❌ [Content] Blob 获取失败:", err);
                    return resolve(null);
                }
            }
            // -------------------------------

            console.log(`🛰️ 请求新 Tab 抓取: ${url.substring(0, 40)}... (第 ${attempt}/${maxRetries} 次尝试)`);

            // 发送给 Background，让它去开 Tab
            chrome.runtime.sendMessage(
            {
                action: "downloadImageViaTab",
                url: url,
            },
            (response) => {
                // 错误处理
                if (chrome.runtime.lastError) {
                console.warn("通信错误:", chrome.runtime.lastError.message);
                resolve(null);
                return;
                }

                if (response && response.success) {
                console.log("✅ Tab 抓取成功!");
                resolve(response.data);
                } else {
                console.warn(
                    "❌ Tab 抓取失败:",
                    response ? response.error : "未知错误"
                );
                resolve(null);
                }
            }
            );
        });

        // 只要返回的不是 null (即成功拿到结果)，直接 return
        if (result) {
            return { status: "success", data: result };
        }

        // 如果没拿到正确结果，且不是最后一次尝试，则等待后重试
        if (attempt < maxRetries) {
            console.log(`⏳ 获取图片数据失败，等待 2 秒后进行第 ${attempt + 1} 次重试...`);
            await new Promise(r => setTimeout(r, intervalMs));
        }
    }

    console.error(`❌ 图片抓取彻底失败，已重试 ${maxRetries} 次。`);
    return { status: "error", data: '图片抓取彻底失败' };
}

/**
 * 确保图片已完全加载且具有真实的宽高
 */
function ensureImageLoaded(img, timeoutMs = 30000) {
    return new Promise((resolve) => {
        // 如果已经加载完成且有尺寸，直接返回
        if (img.complete && img.naturalWidth > 0) return resolve(true);

        const startTime = Date.now();
        const check = () => {
            // 检查是否有有效的 src (排除占位图) 且尺寸大于 0
            const hasValidSrc = img.src && !img.src.includes('data:image/gif;base64') && !img.src.includes('placeholder');
            if (hasValidSrc && img.naturalWidth > 0) {
                resolve(true);
            } else if (Date.now() - startTime > timeoutMs) {
                console.warn("⚠️ 等待图片加载超时 (30s):", img.src);
                resolve(false);
            } else {
                setTimeout(check, 500); // 每 500ms 轮询一次
            }
        };
        
        // 同时也监听事件作为补充
        img.addEventListener('load', () => { if (img.naturalWidth > 0) resolve(true); }, { once: true });
        img.addEventListener('error', () => resolve(false), { once: true });
        
        check();
    });
}

const GEMINI_MODERN_RESPONSE_SELECTOR = '[data-test-id="model-response"][data-turn-status]';
const GEMINI_MODERN_IMAGE_OUTPUT_SELECTOR = '[data-stream-block="assistant_boq_bard_application_ast_ImageGenerationOutput"]';

const IMAGE_DOWNLOAD_BUTTON_SELECTORS = [
    'download-generated-image-button',
    'gem-icon-button[data-test-id="download-generated-image-button"]',
    'button[data-test-id="download-generated-image-button"]',
    'gem-icon-button[data-test-id="image-download-button"]',
    'button[data-test-id="image-download-button"]',
    'button[aria-label="下载完整尺寸的图片"]',
    'button[aria-label="Download full size image"]',
    'button[aria-label="下载图片"]',
    'button[aria-label="Download image"]'
];

const IMAGE_DOWNLOAD_BUTTON_SELECTOR = IMAGE_DOWNLOAD_BUTTON_SELECTORS.join(',');

function getImageDownloadButtonElement(candidate) {
    if (!candidate) return null;
    if (candidate.matches('button')) return candidate;
    return candidate.querySelector('button');
}

function getReplyResponseScopes(block) {
    if (!block) return [];
    const modernResponse = block.closest(GEMINI_MODERN_RESPONSE_SELECTOR);
    if (modernResponse) return [modernResponse];
    return [
        block.closest('model-response'),
        block.closest('response-container'),
        block.closest('conversation-container')
    ].filter((scope, index, scopes) => scope && scopes.indexOf(scope) === index);
}

function isUsableImageDownloadButton(button) {
    if (!button || button.matches(':disabled') || button.getAttribute('aria-disabled') === 'true' ||
        button.closest('[aria-disabled="true"], [hidden], [inert], [aria-hidden="true"]')) return false;

    const style = window.getComputedStyle(button);
    // 图片上的下载按钮在未悬停时会继承 on-hover-button 的 visibility:hidden。
    // 它仍有布局且可通过 click() 触发，不能和禁用或未渲染的按钮混为一谈。
    const isHoverImageControl = !!button.closest('.on-hover-button') &&
        !!button.closest('generated-image, single-image.generated-image, .generated-image-controls');
    return style.display !== 'none' && style.visibility !== 'collapse' &&
        (style.visibility !== 'hidden' || isHoverImageControl) &&
        button.getClientRects().length > 0;
}

// Gemini now places generated-image actions in the response footer, outside
// message-content. Resolve the action from the reply's enclosing response first
// and only then consider document candidates from newest to oldest.
function findImageDownloadButton(block) {
    const responseScopes = getReplyResponseScopes(block);
    const findInScope = (scope) => {
        if (!scope) return null;
        const candidates = Array.from(scope.querySelectorAll(IMAGE_DOWNLOAD_BUTTON_SELECTOR)).reverse();
        for (const candidate of candidates) {
            const button = getImageDownloadButtonElement(candidate);
            if (isUsableImageDownloadButton(button)) return button;
        }
        return null;
    };

    for (const responseScope of responseScopes) {
        const scopedButton = findInScope(responseScope);
        if (scopedButton) return scopedButton;
    }

    const blockButton = findInScope(block);
    if (blockButton) return blockButton;

    const candidates = Array.from(document.querySelectorAll(IMAGE_DOWNLOAD_BUTTON_SELECTOR)).reverse();
    for (const candidate of candidates) {
        const button = getImageDownloadButtonElement(candidate);
        if (!isUsableImageDownloadButton(button)) continue;

        // When a reply scope is known, never fall back to another response's
        // footer action. This prevents an older image from being downloaded.
        if (responseScopes.length) {
            const candidateScopes = getReplyResponseScopes(candidate);
            if (!candidateScopes.some(scope => responseScopes.includes(scope))) continue;
        }
        return button;
    }

    return null;
}

const IMAGE_OVERFLOW_MENU_SELECTOR = '.cdk-overlay-pane [role="menu"].generated-image-overflow-menu';

function findImageOverflowTrigger(block) {
    const triggers = block?.querySelectorAll('generated-image-overflow-menu button[aria-haspopup="menu"]');
    return Array.from(triggers || []).reverse().find(isUsableImageDownloadButton);
}

async function findImageOverflowDownloadButton(block) {
    const trigger = findImageOverflowTrigger(block);
    if (!trigger) return null;

    const wasOpen = trigger.getAttribute('aria-expanded') === 'true';
    const visibleMenus = () => Array.from(document.querySelectorAll(IMAGE_OVERFLOW_MENU_SELECTOR))
        .filter(isVisibleElement);
    const previousMenus = new Set(visibleMenus());
    if (!wasOpen) trigger.click();

    const deadline = Date.now() + 5000;
    while (trigger.isConnected && Date.now() < deadline) {
        const menuId = trigger.getAttribute('aria-controls');
        const menus = visibleMenus();
        const menu = menuId
            ? menus.find(candidate => candidate.id === menuId)
            : menus.find(candidate => wasOpen ? menus.length === 1 : !previousMenus.has(candidate));
        if (menu) {
            const download = Array.from(menu.querySelectorAll('button[role="menuitem"]')).find(item =>
                isUsableImageDownloadButton(item) &&
                (item.querySelector('[fonticonname="download"], [data-mat-icon-name="download"]') ||
                    /^(?:下载(?:图片)?|download(?: image)?)$/i.test(getMenuItemText(item)))
            );
            if (download) return download;
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    }
    return null;
}

function getReplyBlockImages(block) {
    if (!block) return [];
    if (block.matches(GEMINI_MODERN_RESPONSE_SELECTOR)) {
        if (block.getAttribute('data-turn-status') !== 'settled') return [];
        return Array.from(block.querySelectorAll(GEMINI_MODERN_IMAGE_OUTPUT_SELECTOR + ' img')).filter(img => {
            const src = img.src || img.getAttribute('data-src') || '';
            return src && !src.startsWith('data:image/gif;base64') && !src.includes('placeholder');
        });
    }

    const images = Array.from(block.querySelectorAll([
        'generated-image img',
        'single-image.generated-image img',
        '.attachment-container.generated-images img',
        '.image-container img'
    ].join(',')));

    // 兼容旧版 Gemini：旧版需要通过图片下载按钮反查图片容器。
    // 新版的“下载图片”按钮可能已经移到 message-content 外，所以不能再把
    // 下载按钮是否存在作为识别生成图片的必要条件。
    const downloadButtons = Array.from(block.querySelectorAll(IMAGE_DOWNLOAD_BUTTON_SELECTOR));

    for (const downloadButton of downloadButtons) {
        const imageScope = downloadButton.closest('generated-image') ||
            downloadButton.closest('single-image') ||
            downloadButton.closest('.image-container');

        if (!imageScope) continue;

        for (const img of imageScope.querySelectorAll('img.image, single-image img, .image-container img')) {
            images.push(img);
        }
    }

    return images.filter((img, index, arr) => {
        if (arr.indexOf(img) !== index) return false;
        if (img.getAttribute('data-test-id') === 'uploaded-img') return false;
        if (!img.closest('generated-image, .attachment-container.generated-images, single-image')) return false;
        const src = img.src || img.getAttribute('data-src') || '';
        return src && !src.includes('data:image/gif;base64') && !src.includes('placeholder');
    });
}

function getReplyBlockText(block) {
    if (!block) return '';

    // textContent 会把“修改”等图片操作按钮文字也算作模型回复。
    // 在副本中移除生成图片和交互控件，只保留真正的回复正文。
    const clone = block.cloneNode(true);
    if (block.matches(GEMINI_MODERN_RESPONSE_SELECTOR)) {
        clone.querySelectorAll(GEMINI_MODERN_IMAGE_OUTPUT_SELECTOR + ', [data-testid="chat-response-action-bar"]')
            .forEach(element => element.remove());
    }
    clone.querySelectorAll([
        'generated-image',
        'message-actions',
        'button',
        'edit-button',
        'share-button',
        'download-generated-image-button',
        'gem-icon-button',
        'mat-icon'
    ].join(',')).forEach(element => element.remove());

    return (clone.textContent || '').replace(/\s+/g, ' ').trim();
}

function getModernReplyBlocks() {
    return Array.from(document.querySelectorAll(GEMINI_MODERN_RESPONSE_SELECTOR));
}

function getImageReplyBlocks(modernOnly = false) {
    if (!modernOnly) {
        const legacyReplies = document.querySelectorAll('message-content');
        if (legacyReplies.length) return Array.from(legacyReplies);
    }
    return getModernReplyBlocks();
}

function isGeminiTextOnlyImageReply(block) {
    const settled = block.matches(GEMINI_MODERN_RESPONSE_SELECTOR)
        ? block.getAttribute('data-turn-status') === 'settled'
        : block.querySelector('.markdown[aria-busy="false"]');
    return Boolean(settled) &&
        /^我只会生成文本[，,]\s*你提出的问题超出了我的程序逻辑范畴[。.]?$/.test(getReplyBlockText(block));
}

async function findLatestUsableReplyBlock(timeoutMs = 60000, previousReplies, modernOnly = false) {
    const startTime = Date.now();
    let latestNonEmptyBlock = null;

    while (Date.now() - startTime < timeoutMs) {
        const responseBlocks = getImageReplyBlocks(modernOnly).reverse()
            .filter(block => !previousReplies?.has(block));

        for (const block of responseBlocks) {
            if (block.matches(GEMINI_MODERN_RESPONSE_SELECTOR) && block.getAttribute('data-turn-status') !== 'settled') continue;
            const images = getReplyBlockImages(block);
            const textContent = getReplyBlockText(block);

            if (images.length > 0 || (block === responseBlocks[0] && isGeminiTextOnlyImageReply(block))) {
                return block;
            }

            if (!latestNonEmptyBlock && textContent) {
                latestNonEmptyBlock = block;
            }
        }

        await new Promise(r => setTimeout(r, 1000));
    }

    return latestNonEmptyBlock;
}

function findLatestImageReplyBlock(modernOnly = false, previousReplies) {
    return getImageReplyBlocks(modernOnly).reverse()
        .find(block => !previousReplies?.has(block) && getReplyBlockImages(block).length > 0) || null;
}

async function getLatestReplyImages(task_id, { timeoutMs = 180000, previousReplies, modernOnly = false } = {}) {
    await new Promise(r => setTimeout(r, 1000)); // 基础缓冲

    const responseBlocks = getImageReplyBlocks(modernOnly);
    if (!previousReplies && responseBlocks.length === 0){
        const container = document.querySelectorAll("response-container");
        if (container.length === 0) {
            console.log("对话窗口丢失了。");
            return { status: 'error', data: '对话窗口丢失了。' };
        }
        console.log("未找到回答");
        return { status: 'error', data: '未找到回答' };
    } 

    const lastBlock = await findLatestUsableReplyBlock(timeoutMs, previousReplies, modernOnly);
    if (!lastBlock) {
        console.log("未找到有效回答");
        return { status: 'error', data: '未找到有效回答' };
    }
    
    // 1. 获取图片
    const originalImages = getReplyBlockImages(lastBlock);
    const textContent = getReplyBlockText(lastBlock);
    // 如果没有图片，直接返回包含文本的错误对象
    console.log(`🖼️ 检测到 ${originalImages.length} 张图片`);
    if (originalImages.length === 0) {
        return {
            status: 'error',
            data: 'show-' + (textContent || '未找到生成的图片，请重试。')
        };
    }
    
    // 确保图片加载完成（为了获取 naturalWidth/Height）
    await Promise.all(originalImages.map(img => ensureImageLoaded(img)));
    
    // 2. 并发处理图片转换
    // 使用 map 返回 Promise，最后由 Promise.all 统一收集结果
    const processingPromises = originalImages.map(async (img) => {
        const w = img.naturalWidth;
        const h = img.naturalHeight;

        // --- 过滤逻辑 (示例) ---
        // if (w < 200 || h < 200) return null; 
        
        const bestUrl = getHighestResUrl(img);
        
        console.log(`⚡ 正在从显存提取图片: ${w}x${h}  ${bestUrl}`);
        
        try {
            // 假设 imageUrlToBase64 是你外部定义的函数
            const base64 = await imageUrlToBase64(bestUrl);
            if (base64.status === 'error') {
                console.warn("❌ 图片转码失败");
                return null;
            }else{
                console.log("✅ 图片转码成功!");
            }
            return base64.data; // 直接返回结果，如果是失败或过滤掉的，返回 null/undefined
        } catch (e) {
            console.warn("❌ 图片转码异常", e);
            return null;
        }
    });

    // 等待所有转换完成
    const results = await Promise.all(processingPromises);

    if (results.length === 0) {
        return { status: 'error', data: 'show-图片生成失败，请重试。' };
    }else{
      // 3. 过滤掉失败的(null)或未定义的项，得到纯净的 base64 数组
      const validBase64Images = results.filter((item) => item);

      if (validBase64Images.length === 0) {
          return { status: 'error', data: 'show-图片已生成，但图片数据提取失败，请重试。' };
      }

      return {
          status: "success",
          data: validBase64Images,
          message: textContent ? 'show-' + textContent : null
      };
    }
}

function isDownloadNoticeVisible(control) {
    return control?.isConnected && isVisibleElement(control) &&
        !control.closest('[hidden], [aria-hidden="true"]') &&
        window.getComputedStyle(control).visibility === 'visible';
}

function getImageDownloadNoticeControls() {
    const controlSelector = 'button, [role="button"], label, a[href], [onclick], [tabindex]:not([tabindex="-1"])';
    const controls = new Set(document.querySelectorAll('[aria-label="知道了"]'));
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.textContent.trim() !== '知道了') continue;
        const element = node.parentElement;
        if (element) controls.add(element.closest(controlSelector) || element);
    }
    return Array.from(controls).filter(isDownloadNoticeVisible);
}

const WELLBEING_NOTICE_DISMISS_SELECTOR = 'digital-wellbeing-nudge button.dismiss-button';

async function waitForDownloadNoticeToClose(notice) {
    const deadline = Date.now() + 2000;
    while (isDownloadNoticeVisible(notice) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (!isDownloadNoticeVisible(notice)) return true;

    console.warn("⚠️ 下载提示仍未关闭");
    return false;
}

function createWellbeingNoticeDismissal() {
    let closingNotice;
    return async () => {
        if (!isDownloadNoticeVisible(closingNotice)) {
            const dismiss = Array.from(document.querySelectorAll(WELLBEING_NOTICE_DISMISS_SELECTOR))
                .find(isDownloadNoticeVisible);
            if (!dismiss) return true;
            if (!isUsableImageDownloadButton(dismiss)) return false;

            closingNotice = dismiss.closest('mat-dialog-container, [role="dialog"]') || dismiss;
            dismiss.click();
            console.log("已点击「知道了」，关闭休息提示");
        }
        return waitForDownloadNoticeToClose(closingNotice);
    };
}

function findReplyMenuTrigger(block) {
    if (!block?.isConnected) return null;

    const scopes = new Set([
        ...getReplyResponseScopes(block),
        block.closest('response-container'),
        block.closest('.conversation-container'),
        block.closest('[data-testid="latest-turn-exchange"]')
    ]);
    for (const scope of scopes) {
        const triggers = scope?.querySelectorAll('[data-test-id="more-menu-button"][aria-controls]') || [];
        for (const trigger of triggers) {
            const button = getImageDownloadButtonElement(trigger);
            if (isUsableImageDownloadButton(button)) return { trigger, button };
        }
    }
    return null;
}

async function clickReplyMenuDownload(block, downloadLabel) {
    const menuTrigger = findReplyMenuTrigger(block);
    if (!menuTrigger) return false;

    const { trigger, button } = menuTrigger;
    if (trigger.getAttribute('aria-expanded') !== 'true') button.click();

    // The footer menu is rendered in an overlay. Its trigger points to the menu for this reply.
    const items = await waitForGeminiPopupItems(trigger);
    if (!block.isConnected || !trigger.isConnected) return false;

    const item = items.find(candidate => {
        if (!isUsableImageDownloadButton(candidate)) return false;
        const label = candidate.querySelector('.gem-menu-item-label') || candidate;
        return downloadLabel.test(candidate.getAttribute('aria-label')) || downloadLabel.test(getMenuItemText(label));
    });
    return clickMenuItem(item);
}

function clickImageReplyMenuDownload(block) {
    return clickReplyMenuDownload(block, /^(?:下载图片|download image)$/i);
}

async function clickGeminiImageDownload(block) {
    if (!block?.isConnected) return false;

    const button = findImageDownloadButton(block) || await findImageOverflowDownloadButton(block);
    if (!button?.isConnected) return clickImageReplyMenuDownload(block);

    button.click();
    return true;
}

async function downloadImage(task_id, modernOnly = false, previousReplies) {
    console.log("开始下载图片...");
    await new Promise(r => setTimeout(r, 1000)); // 基础缓冲

    const lastBlock = findLatestImageReplyBlock(modernOnly, previousReplies) ||
        await findLatestUsableReplyBlock(undefined, previousReplies, modernOnly);
    if (!lastBlock || getReplyBlockImages(lastBlock).length === 0) {
        console.warn("⚠️ 未找到包含生成图片的回答");
        return false;
    }

    const prepareIntercept = () => new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ action: "prepare_intercept", task_id: task_id }, (response) => {
            if (chrome.runtime.lastError) return reject(chrome.runtime.lastError);
            if (response && response.success) return resolve(response.data);
            reject(new Error(response ? response.error : "Unknown error"));
        });
    });

    try {
        // Arm interception before the download click. Gemini can re-render the
        // footer, so resolve the live button immediately before every click.
        await prepareIntercept();
        await new Promise(r => setTimeout(r, 1000));

        const clickDownloadButton = async () => {
            const currentReplyBlock = findLatestImageReplyBlock(modernOnly, previousReplies) || lastBlock;
            return clickGeminiImageDownload(currentReplyBlock);
        };

        const clearWellbeingNotice = createWellbeingNoticeDismissal();

        const existingNoticeControls = new Set(getImageDownloadNoticeControls());
        if (await clearWellbeingNotice()) {
            if (!await clickDownloadButton()) {
                console.warn("⚠️ 未找到图片下载按钮");
                return false;
            }
            console.log("🚀 图片下载按钮已点击，等待拦截数据...");
        }
        let retryCount = 1;
        let closingNotice;
        const retryTimer = setInterval(async () => {
            retryCount++;
            if (retryCount >= 3) clearInterval(retryTimer);
            if (!await clearWellbeingNotice()) return;

            if (!isDownloadNoticeVisible(closingNotice)) {
                closingNotice = getImageDownloadNoticeControls()
                    .find(control => !existingNoticeControls.has(control) && isUsableImageDownloadButton(control));
                if (closingNotice) {
                    closingNotice.click();
                    console.log("已点击「知道了」，准备重试图片下载");
                }
            }

            if (closingNotice && !await waitForDownloadNoticeToClose(closingNotice)) return;

            if (await clickDownloadButton()) {
                console.log(`🔄 第 ${retryCount} 次点击图片下载按钮...`);
            } else {
                console.warn(`⚠️ 第 ${retryCount} 次未找到图片下载按钮`);
            }
        }, 10000);
        return true;
    } catch (error) {
        console.error("❌ 拦截图片下载失败:", error);
        return false;
    }
}


/**
 * 视频专用下载逻辑
 */
function findVideoReplyBlock(replyKey) {
    if (typeof replyKey === 'string') {
        return getModernReplyBlocks().find(reply => getModernVideoReplyKey(reply) === replyKey);
    }
    return replyKey?.isConnected ? replyKey : null;
}

function findVideoDownloadButton(block) {
    if (!block) return null;
    if (block.matches(GEMINI_MODERN_RESPONSE_SELECTOR)) return findModernVideoDownloadButton(block);

    const button = block.querySelector('button[aria-label="下载视频"], button[aria-label="Download video" i]');
    return isUsableImageDownloadButton(button) ? button : null;
}

async function clickVideoReplyMenuDownload(block) {
    return clickReplyMenuDownload(block, /^(?:下载视频|download video)$/i);
}

async function downloadVideo(task_id, replyKey) {
    console.log("开始触发视频下载...");
    await new Promise(r => setTimeout(r, 1000)); // 基础缓冲

    const clearWellbeingNotice = createWellbeingNoticeDismissal();
    const noticeCleared = await clearWellbeingNotice();

    const reply = findVideoReplyBlock(replyKey);
    if (!noticeCleared || findVideoDownloadButton(reply) || findReplyMenuTrigger(reply)) {
        console.log("🖱️ 找到'下载视频'按钮，准备触发拦截...");

        try {
            const interceptPromise = new Promise((resolve, reject) => {
                chrome.runtime.sendMessage({ 
                    action: "prepare_intercept",
                    task_id: task_id,
                    task_action: "generate_video" 
                }, (response) => {
                    if (chrome.runtime.lastError) return reject(chrome.runtime.lastError);
                    if (response && response.success) {
                        resolve(response.data);
                    } else {
                        reject(new Error(response ? response.error : "Unknown error"));
                    }
                });
            });
            await interceptPromise;
            await new Promise(r => setTimeout(r, 1000)); 

            const clickDownloadButton = async () => {
                const currentReply = findVideoReplyBlock(replyKey);
                const currentDownloadBtn = findVideoDownloadButton(currentReply);
                if (!currentDownloadBtn) return clickVideoReplyMenuDownload(currentReply);
                currentDownloadBtn.click();
                console.log("🚀 '下载视频'已点击，由 Background 处理文件...");
                return true;
            };

            // 触发点击；如果页面下载事件没有立即生效，每 10 秒补点一次，最多 3 次。
            if (await clearWellbeingNotice() && !await clickDownloadButton()) return false;
            let retryCount = 1;
            const retryTimer = setInterval(async () => {
                retryCount++;
                if (retryCount >= 3) clearInterval(retryTimer);
                if (await clearWellbeingNotice()) await clickDownloadButton();
            }, 10000);
            return true;
        } catch (error) {
            console.error("❌ 拦截下载失败:", error);
            return false;
        }
    } else {
        console.warn("⚠️ 页面未找到'下载视频'按钮");
        return false;
    }
}

// ==========================================
// 4. 动作执行 (粘贴、发送)
// ==========================================

const MIME_EXTENSION_MAP = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'image/svg+xml': 'svg',
    'image/avif': 'avif',
    'image/heic': 'heic'
};

function extractMimeFromBase64(base64Str) {
    if (typeof base64Str !== 'string') return null;
    const match = base64Str.match(/^data:([^;]+);base64,/i);
    return match ? match[1].toLowerCase() : null;
}

function normalizeFilenameWithExtension(nameHint, extension) {
    let baseName = 'image';
    if (typeof nameHint === 'string' && nameHint.trim()) {
        baseName = nameHint.trim();
        const queryIndex = baseName.search(/[?#]/);
        if (queryIndex !== -1) baseName = baseName.slice(0, queryIndex);
        baseName = baseName.replace(/\.[^/.]+$/, '');
        if (!baseName.trim()) baseName = 'image';
    }
    return `${baseName}.${extension}`;
}

function inferImageFileInfo(base64Str, nameHint) {
    const mimeFromData = extractMimeFromBase64(base64Str);
    let extension = null;

    if (mimeFromData && MIME_EXTENSION_MAP[mimeFromData]) {
        extension = MIME_EXTENSION_MAP[mimeFromData];
    } else if (mimeFromData && mimeFromData.includes('/')) {
        extension = mimeFromData.split('/').pop();
    }

    if (!extension && typeof nameHint === 'string') {
        const extMatch = nameHint.match(/\.([a-z0-9]+)$/i);
        if (extMatch && extMatch[1]) {
            extension = extMatch[1].toLowerCase();
        }
    }

    if (!extension) extension = 'png';
    if (extension === 'jpeg') extension = 'jpg';

    let mimeType = mimeFromData;
    if (!mimeType) {
        mimeType = extension === 'jpg' ? 'image/jpeg' : `image/${extension}`;
    } else if (mimeType === 'image/jpg') {
        mimeType = 'image/jpeg';
    }

    const filename = normalizeFilenameWithExtension(nameHint, extension);
    return { mimeType, filename };
}

function findGeminiPromptInput() {
    return document.querySelector('[data-chat-composer-dock] [data-test-id="prompt-input"][contenteditable="true"]') ||
        document.querySelector('div[contenteditable="true"]') ||
        document.querySelector('rich-textarea div[role="textbox"]');
}

async function uploadGeminiAttachment(file, options) {
    const inputBox = findGeminiPromptInput();
    if (!inputBox) throw new Error("找不到输入框");

    const transfer = new DataTransfer();
    transfer.items.add(file);
    if (!/^(image|video)\//.test(file.type)) {
        const composer = inputBox.closest('[data-chat-composer-dock]') || document;
        const fileInput = composer.querySelector('input[type="file"]:not([webkitdirectory])');
        if (!fileInput) throw new Error("找不到文件上传控件");

        return waitForUploadSuccess(() => {
            fileInput.files = transfer.files;
            fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        }, options);
    }

    inputBox.blur();
    await new Promise(resolve => setTimeout(resolve, 100));
    inputBox.focus();
    await new Promise(resolve => setTimeout(resolve, 300));
    const pasteEvent = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: transfer
    });
    return waitForUploadSuccess(() => {
        inputBox.dispatchEvent(pasteEvent);
    }, options);
}

function findGeminiSendButton(root = document, canUse = () => true) {
    const selectors = [
        'button[data-test-id="send-button"]',
        'button[type="submit"][aria-label="发送消息"]',
        'button[type="submit"][aria-label="Send message" i]',
        'button[aria-label="Send"]',
        'button[aria-label="发送"]'
    ];
    return Array.from(root.querySelectorAll(selectors.join(', '))).find(canUse);
}

async function sendPrompt(text) {
    console.log("📝 输入文字并发送...");
    const newInputSelector = '[data-chat-composer-dock] [data-test-id="prompt-input"][contenteditable="true"]';
    const clearWellbeingNotice = createWellbeingNoticeDismissal();
    if (!await clearWellbeingNotice()) throw new Error("休息提示仍未关闭，无法发送");

    const inputBox = findGeminiPromptInput();
    if (!inputBox) throw new Error("找不到输入框");

    inputBox.focus();
    document.execCommand('insertText', false, text);

    const isNewComposer = inputBox.matches(newInputSelector);
    const canSend = button => isVisibleElement(button) &&
        !button.matches(':disabled') && !button.closest('[hidden], [inert], [aria-hidden="true"], [aria-disabled="true"]');
    await new Promise(resolve => setTimeout(resolve, 500));

    const deadline = Date.now() + 5000;
    let foundButton = false;
    let noticeCleared = true;
    while (Date.now() < deadline) {
        noticeCleared = await clearWellbeingNotice();
        if (!noticeCleared) {
            await new Promise(resolve => setTimeout(resolve, 200));
            continue;
        }

        const scope = isNewComposer
            ? document.querySelector(newInputSelector)?.closest('[data-chat-composer-dock]')
            : document;
        const sendBtn = scope && findGeminiSendButton(scope, button => {
            foundButton = true;
            return canSend(button);
        });
        if (sendBtn) {
            sendBtn.click();
            console.log("🚀 发送按钮已点击");
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    }

    if (!noticeCleared) throw new Error("休息提示仍未关闭，无法发送");
    throw new Error(foundButton ? "发送按钮尚不可用" : "找不到发送按钮");
}

async function selectGeminiGenerationTool(action, options = {}) {
    const { strict = false } = options;
    if (action !== "generate_image" && action !== "generate_video") {
        return;
    }

    const toolboxSelectors = [
        ".toolbox-drawer-button",
        'button[aria-label="打开输入区域菜单，以选择工具和上传内容类型"]',
        'button[aria-label="上传和工具"]',
        'button[aria-label="Upload and tools"]',
        'gem-icon-button[arialabel="上传和工具"] button',
        'gem-icon-button[arialabel="Upload and tools"] button',
        'gem-icon-button[arialabel="上传和工具"]',
        'gem-icon-button[arialabel="Upload and tools"]',
        'gem-icon-button.menu-button button',
        'gem-icon-button.menu-button'
    ];

    let toolboxBtn = null;
    for (const selector of toolboxSelectors) {
        const candidate = document.querySelector(selector);
        if (candidate) {
            toolboxBtn = candidate.tagName === 'GEM-ICON-BUTTON'
                ? (candidate.querySelector('button') || candidate)
                : candidate;
            break;
        }
    }

    if (!toolboxBtn) {
        const inputMenuBtn = document.querySelector('button[aria-label="打开输入菜单，以选择工具和上传内容类型"]');
        if (inputMenuBtn) {
            return selectGeminiInputMenuTool(inputMenuBtn, action);
        }

        console.warn("⚠️ 未找到工具箱按钮");
        if (strict) {
            return false;
        }
        await new Promise(r => setTimeout(r, 1000));
        return false;
    }

    toolboxBtn.click();
    console.log("🚀 工具箱按钮已点击");

    await new Promise(r => setTimeout(r, 1000));

    const overlayPanes = document.querySelectorAll('.cdk-overlay-pane');
    const targetBtnText = action === "generate_video" ? "视频" : "图片";
    let foundTargetBtn = false;

    for (const pane of overlayPanes) {
        const buttons = pane.querySelectorAll('button');
        for (const btn of buttons) {
            if (btn.textContent.includes(targetBtnText)) {
                btn.click();
                console.log(`🚀 '${targetBtnText}'按钮已点击`);
                foundTargetBtn = true;
                break;
            }
        }
        if (foundTargetBtn) break;
    }

    if (!foundTargetBtn) {
        const targetMenuText = action === "generate_video" ? "制作视频" : "制作图片";
        const startTime = Date.now();
        while (!foundTargetBtn && Date.now() - startTime < 5000) {
            const menuItems = document.querySelectorAll('.cdk-overlay-pane gem-menu-item[role="menuitem"], .cdk-overlay-pane gem-menu-item[role="menuitemcheckbox"]');
            for (const item of menuItems) {
                if (isVisibleElement(item) && getMenuItemText(item) === targetMenuText) {
                    foundTargetBtn = clickMenuItem(item);
                    if (foundTargetBtn) console.log(`🚀 '${targetMenuText}'菜单项已点击`);
                    break;
                }
            }
            if (!foundTargetBtn) await new Promise(r => setTimeout(r, 200));
        }
    }

    if (!foundTargetBtn) {
        console.warn(`⚠️ 未找到'${targetBtnText}'按钮`);
        if (strict) {
            return false;
        }
    }

    await new Promise(r => setTimeout(r, 1000));
    return foundTargetBtn;
}

async function selectGeminiInputMenuTool(inputMenuBtn, action) {
    if (inputMenuBtn.getAttribute('aria-expanded') !== 'true') {
        inputMenuBtn.click();
        console.log("🚀 工具箱按钮已点击");
    }

    const targetBtnText = action === "generate_video" ? "视频" : "图片";
    const toolLabel = action === "generate_video"
        ? /^(?:(?:制作|生成|创建|创作)视频|视频|(?:create|generate) (?:a )?video|video)(?:\s|$)/i
        : /^(?:(?:制作|生成|创建)图片|图片|(?:create|generate) (?:an? )?images?|images?)(?:\s|$)/i;
    const menuItemSelector = '[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], button';
    const deadline = Date.now() + 6000;

    while (Date.now() < deadline) {
        // 新版菜单打开后才设置 aria-controls，菜单可挂载到聊天区域外。
        const menuId = inputMenuBtn.getAttribute('aria-controls');
        const menu = menuId && document.getElementById(menuId);
        const item = menu && Array.from(menu.querySelectorAll(menuItemSelector)).find(item => {
            if (!isVisibleElement(item) || item.disabled || item.getAttribute('aria-disabled') === 'true') return false;
            if (toolLabel.test(item.getAttribute('aria-label') || '')) return true;

            // 图标的文本也会进入 textContent，例如 image_create生成图片。
            const label = item.cloneNode(true);
            label.querySelectorAll('[aria-hidden="true"]').forEach(icon => icon.remove());
            return toolLabel.test(getMenuItemText(label));
        });

        if (clickMenuItem(item)) {
            console.log(`🚀 '${targetBtnText}'菜单项已点击`);
            await new Promise(r => setTimeout(r, 1000));
            return true;
        }
        await new Promise(r => setTimeout(r, 200));
    }

    console.warn(`⚠️ 未找到'${targetBtnText}'按钮`);
    return false;
}

function isVisibleElement(element) {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
}

function getModeMenuItems() {
    return Array.from(document.querySelectorAll([
        '.mat-mdc-menu-content button',
        '.cdk-overlay-pane gem-menu-item[role^="menuitem"]',
        '.cdk-overlay-pane [data-test-id^="bard-mode-option-"]',
        '.cdk-overlay-pane [data-mode-id]'
    ].join(','))).filter(isVisibleElement);
}

function getMenuItemText(menuItem) {
    return (menuItem && menuItem.textContent ? menuItem.textContent : '').replace(/\s+/g, ' ').trim();
}

function hasModelLimit(menuItem, text) {
    const normalizedText = (text || getMenuItemText(menuItem)).toLowerCase();
    return normalizedText.includes('用量限额') ||
        normalizedText.includes('数量上限') ||
        normalizedText.includes('limit');
}

function clickMenuItem(menuItem) {
    if (!menuItem) return false;
    const clickable = menuItem.tagName === 'GEM-MENU-ITEM'
        ? (menuItem.querySelector('[role="menuitem"]') || menuItem)
        : menuItem;

    if (typeof clickable.click === 'function') {
        clickable.click();
        return true;
    }

    return false;
}

async function waitForModeMenuItems(timeoutMs = 5000) {
    const startTime = Date.now();
    while (Date.now() - startTime < timeoutMs) {
        const items = getModeMenuItems();
        if (items.length > 0) {
            return items;
        }
        await new Promise(r => setTimeout(r, 200));
    }
    return [];
}

async function waitForGeminiPopupItems(trigger, fallbackMenuSelector) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
        const menuId = trigger.getAttribute('aria-controls');
        const menu = (menuId && document.getElementById(menuId)) ||
            (fallbackMenuSelector && Array.from(document.querySelectorAll(fallbackMenuSelector)).find(isVisibleElement));
        const items = menu && Array.from(menu.querySelectorAll('[role^="menuitem"], [role="option"], button')).filter(isVisibleElement);
        if (items?.length) return items;
        await new Promise(r => setTimeout(r, 200));
    }
    return [];
}

async function selectGeminiImageAspectRatio(ratio) {
    if (typeof ratio !== 'string' || !ratio.trim()) return;
    const trigger = Array.from(document.querySelectorAll('input-companion-chip button[aria-haspopup="menu"]'))
        .find(button => isVisibleElement(button) && !button.disabled && button.getAttribute('aria-disabled') !== 'true' &&
            (button.querySelector('mat-icon[data-mat-icon-name="aspect_ratio"]') ||
                /^\d+:\d+$/.test(getMenuItemText(button))));
    if (!trigger) return;

    try {
        if (trigger.getAttribute('aria-expanded') !== 'true') trigger.click();
        const items = await waitForGeminiPopupItems(trigger,
            '.cdk-overlay-pane [role="menu"][aria-label="宽高比"], .cdk-overlay-pane [role="menu"][aria-label="Aspect ratio" i]');
        const item = items.find(option => option.getAttribute('role') === 'menuitemradio' &&
            option.getAttribute('aria-disabled') !== 'true' &&
            (option.getAttribute('aria-label') || getMenuItemText(option)).trim() === ratio.trim());
        if (item && item.getAttribute('aria-checked') !== 'true') item.click();
    } catch (error) {
        console.warn('⚠️ 图片宽高比选择失败，继续发送任务', error);
    } finally {
        if (trigger.getAttribute('aria-expanded') === 'true') trigger.click();
    }
}

async function selectGeminiVideoRatioFromPopup(trigger, targetRatio) {
    const isOpen = trigger.getAttribute('aria-expanded') === 'true';
    if (trigger.getAttribute('aria-label').includes(targetRatio)) {
        if (isOpen) trigger.click();
        console.log(`🚀 视频比例已是 ${targetRatio}`);
        return true;
    }

    if (!isOpen) trigger.click();
    const items = await waitForGeminiPopupItems(trigger);
    const item = items.find(item => item.getAttribute('role') === 'menuitemradio' &&
        item.getAttribute('aria-disabled') !== 'true' &&
        getMenuItemText(item).includes(targetRatio));
    if (item) {
        if (item.getAttribute('aria-checked') === 'true') {
            if (trigger.getAttribute('aria-expanded') === 'true') trigger.click();
            console.log(`🚀 视频比例已是 ${targetRatio}`);
            return true;
        }
        item.click();
        console.log(`🚀 视频比例已切换至 ${targetRatio}`);
        await new Promise(r => setTimeout(r, 500));
        return true;
    }

    if (trigger.getAttribute('aria-expanded') === 'true') trigger.click();
    console.warn(`⚠️ 未找到视频比例 ${targetRatio}`);
    return false;
}

async function selectGeminiVideoAspectRatio(targetRatio = "16:9", options = {}) {
    const { strict = false } = options;
    const ratioBtnSelectors = [
        'button[aria-haspopup="menu"] .gds-body-s',
        'button .gds-body-s',
        'button .gds-body-m'
    ];

    let ratioBtn = null;
    for (const selector of ratioBtnSelectors) {
        const labels = document.querySelectorAll(selector);
        for (const label of labels) {
            const text = (label.textContent || '').replace(/\s+/g, ' ').trim();
            if (!text.includes('16:9') && !text.includes('9:16') && !text.includes('横向') && !text.includes('纵向')) continue;

            const candidate = label.closest('button');
            if (candidate && isVisibleElement(candidate)) {
                ratioBtn = candidate;
                break;
            }
        }
        if (ratioBtn) break;
    }

    if (!ratioBtn) {
        const popupTrigger = Array.from(document.querySelectorAll(
            'button[aria-haspopup="menu"][aria-label^="宽高比"], button[aria-haspopup="menu"][aria-label^="Aspect ratio" i]'
        )).find(isVisibleElement);
        if (popupTrigger) return selectGeminiVideoRatioFromPopup(popupTrigger, targetRatio);

        console.warn("⚠️ 未找到视频比例按钮");
        return strict ? false : false;
    }

    ratioBtn.click();
    console.log("🚀 视频比例菜单已打开");

    const startTime = Date.now();
    let ratioItems = [];
    while (Date.now() - startTime < 5000) {
        ratioItems = Array.from(document.querySelectorAll('.cdk-overlay-pane input-companion-item[role="menuitemradio"]')).filter(isVisibleElement);
        if (ratioItems.length > 0) break;
        await new Promise(r => setTimeout(r, 200));
    }

    if (ratioItems.length === 0) {
        console.warn("⚠️ 未找到视频比例菜单项");
        return strict ? false : false;
    }

    for (const item of ratioItems) {
        const text = (item.getAttribute('aria-label') || item.textContent || '').replace(/\s+/g, ' ').trim();
        if (!text.includes(targetRatio)) continue;

        if (item.getAttribute('aria-checked') === 'true') {
            console.log(`🚀 视频比例已是 ${targetRatio}`);
            return true;
        }

        item.click();
        console.log(`🚀 视频比例已切换至 ${targetRatio}`);
        await new Promise(r => setTimeout(r, 500));
        return true;
    }

    console.warn(`⚠️ 未找到视频比例 ${targetRatio}`);
    return strict ? false : false;
}

async function selectGeminiModel(action, modelName, options = {}) {
    const { allowFallback = true, strict = false, modelAliases = [] } = options;
    const targetModel = (modelName && modelName.trim() !== '') ? modelName.trim() : "Pro";
    const modelLabels = [targetModel, ...modelAliases];
    const modeBtnSelectors = [
        'div[aria-label*="打开模式选择器"]',
        'button[aria-label*="打开模式选择器"]',
        'div[aria-label*="Open mode selector"]',
        'button[aria-label*="Open mode selector"]',
        'button[data-test-id="bard-mode-menu-button"]',
        '[data-test-id="bard-mode-menu-button"] button',
        'button[aria-haspopup="menu"][aria-controls^="ng-menu-"]'
    ];

    let modeBtn = null;
    for (const selector of modeBtnSelectors) {
        const candidate = document.querySelector(selector);
        if (candidate && isVisibleElement(candidate)) {
            modeBtn = candidate;
            break;
        }
    }

    if (!modeBtn) {
        console.warn("⚠️ 未找到模式按钮");
        if (strict) {
            return false;
        }
        return false;
    }

    const currentModelLabel = modeBtn.querySelector('.picker-primary-text');
    const currentModelFromAria = (modeBtn.getAttribute('aria-label') || '')
        .match(/当前模式为[“"]([^”"]+)[”"]/)?.[1];
    const popupModel = (modeBtn.getAttribute('aria-label') || '')
        .match(/^(?:已选模型|Selected model)\s*[:：]\s*(.+)$/i)?.[1];
    const currentModel = (currentModelLabel?.textContent || currentModelFromAria || popupModel || '')
        .replace(/\s+/g, ' ').trim();
    if (modelLabels.includes(currentModel)) {
        if (popupModel && modeBtn.getAttribute('aria-expanded') === 'true') modeBtn.click();
        console.log(`🚀 [5/5] 当前已是 ${targetModel} 模式`);
        return true;
    }

    if (!popupModel || modeBtn.getAttribute('aria-expanded') !== 'true') {
        modeBtn.click();
        console.log("🚀 模式选择已点击");
    }

    const menuItems = popupModel ? await waitForGeminiPopupItems(modeBtn) : await waitForModeMenuItems();
    let foundTargetBtn = false;
    let quantityLimitReached = false;

    for (const item of menuItems) {
        const itemText = getMenuItemText(item);
        const itemLabel = popupModel ? item.getAttribute('aria-label') || '' : '';
        if (!modelLabels.some(label => itemText.includes(label) || itemLabel.includes(label))) continue;

        if (hasModelLimit(item, itemText)) {
            console.warn(`⚠️ [5/5] ${targetModel} 模式用量限额/数量上限`);
            quantityLimitReached = true;
            break;
        }

        if (popupModel && (item.disabled || item.getAttribute('aria-disabled') === 'true')) continue;
        const alreadySelected = item.getAttribute('data-active') === 'true' ||
            item.classList.contains('selected') ||
            item.classList.contains('active') ||
            (popupModel && item.getAttribute('aria-checked') === 'true');

        if (!alreadySelected) {
            clickMenuItem(item);
        } else if (popupModel && modeBtn.getAttribute('aria-expanded') === 'true') {
            modeBtn.click();
        }

        console.log(`🚀 [5/5] 已切换至 ${targetModel} 模式`);
        foundTargetBtn = true;
        break;
    }

    if (action === "generate_video" && !foundTargetBtn) {
        if (popupModel && modeBtn.getAttribute('aria-expanded') === 'true') modeBtn.click();
        const reason = quantityLimitReached ? "该模型数量上限" : "未找到指定的模型";
        console.warn(`⚠️ 视频生成模式选择失败: ${reason}`);
        if (strict) {
            return false;
        }
        return false;
    }

    if (!allowFallback && !foundTargetBtn) {
        if (modeBtn.getAttribute('aria-expanded') === 'true' || menuItems.length > 0) {
            const backdrop = document.querySelector('.cdk-overlay-backdrop.cdk-overlay-backdrop-showing');
            (backdrop || modeBtn).click();
        }
        const reason = quantityLimitReached ? "该模型数量上限" : "未找到指定的模型";
        if (strict) {
            console.warn(`⚠️ 模式选择失败: ${targetModel} (${reason})`);
            return false;
        }
        throw new Error(`模式选择失败: ${targetModel} (${reason})`);
    }

    if (!foundTargetBtn && allowFallback && targetModel !== "思考") {
        console.log("⚠️ 准备降级至 '思考' 模式...");
        const fallbackMenuItems = menuItems.length > 0 ? menuItems : await waitForModeMenuItems(1500);
        for (const item of fallbackMenuItems) {
            const itemText = getMenuItemText(item);
            if (!itemText || !itemText.includes("思考")) continue;

            if (hasModelLimit(item, itemText)) {
                console.warn("⚠️ [5/5] '思考' 模式用量限额 (全部限额了)");
                break;
            }

            const alreadySelected = item.getAttribute('data-active') === 'true' ||
                item.classList.contains('selected') ||
                item.classList.contains('active');

            if (!alreadySelected) {
                clickMenuItem(item);
            }

            console.log("🚀 [5/5] 降级成功，已切换至 '思考' 模式");
            foundTargetBtn = true;
            break;
        }
    }

    if (!foundTargetBtn) console.warn("⚠️ [5/5] 模式切换失败: 未找到任何可用模型");
    return foundTargetBtn;
}

async function createNewChat(action, modelName, targetRatio = "9:16") {
    console.log(`📝 开启新对话 (动作: ${action}, 模型: ${modelName || '默认 Pro'})`);
    
    await new Promise(r => setTimeout(r, 500)); // UI 缓冲

    const sendBtn = document.querySelector('button[aria-label*="New chat"]') || 
                    document.querySelector('button[aria-label*="发起新对话"]') ||   document.querySelector('a[aria-label*="发起新对话"]');
    
    if (sendBtn) {
        sendBtn.click();
        console.log("🚀 开启新对话已点击");

        await new Promise(r => setTimeout(r, 1000));
        const toolSelected = await selectGeminiGenerationTool(action);
        await selectGeminiModel(action, modelName);
        if (action === "generate_video") {
            await selectGeminiVideoAspectRatio(targetRatio || "9:16");
        }
        return toolSelected;
    } else {
        throw new Error("找不到开启新对话");
    }
}

async function prepareGeminiImagePreload() {
    console.log("🖼️ 预加载 Gemini 图片模式 (尝试选择 Neon)");
    const toolReady = await selectGeminiGenerationTool("generate_image", { strict: true });
    if (toolReady) {
        try {
            await selectGeminiModel("generate_image", "Neon", {
                allowFallback: false,
                strict: true,
                modelAliases: ["4 Neon", "Deeper analysis"]
            });
        } catch (err) {
            console.warn("⚠️ 预加载时尝试选择 Neon 失败:", err);
        }
    }
    return { success: !!toolReady };
}

// ==========================================
// 5. 流程编排 (测试入口)
// ==========================================

async function typeAndSend(text = "根据图片，生成一张有年代感的图片", task_id = 0, image=[], is_continue = false, action = "generate_image", model = "Pro", usePreloadedTab = false, targetRatio = "9:16", { localTest = false, resumeVideo, ratios } = {}) {
    const log = document.getElementById('status-log');
    if(log) log.innerText = `🚀 任务启动: ${task_id} (${action})`;
    let urlId = null;
    let taskCompletionSent = false;
    let uploadResults = [];
    let modernImageFlow = false;
    let waitForNewImage = false;
    let previousReplies;
    let previousVideoReplyKeys;
    let checkBlankReply;
    if (action === "generate_video") activeVideoReplyTasks.add(task_id);
    try {
        if (resumeVideo) {
            previousVideoReplyKeys = new Set();
            if (log) log.innerText = "页面已刷新，正在继续等待本轮视频…";
        } else {
            // ==========================================
            // 1. 完整流程 (解开注释)
            // ==========================================
            // Step 1: 开启上传监听 (确保你注入了 injected.js 并能触发事件)
            if (usePreloadedTab) {
                console.log(`1/5 复用预加载页面... [Action: ${action}, Model: ${model}]`);
                if(log) log.innerText = "1/5 复用预加载页面...";
                await new Promise(r => setTimeout(r, 1000));
            } else {
                console.log(`1/5 创建新聊天窗口... [Action: ${action}, Model: ${model}]`);
                if(log) log.innerText = "1/5 创建新聊天窗口...";
                const toolSelected = await createNewChat(action, model, targetRatio);
                if (localTest && !toolSelected) throw new Error(action === "generate_video" ? "未能选中创作视频工具" : "未能选中生成图片工具");
                await new Promise(r => setTimeout(r, 2000));
            }

            // if(!is_continue) {
            //     console.log("1/5 创建新聊天窗口...");
            //     if(log) log.innerText = "1/5 创建新聊天窗口...";
            //     await createNewChat();
            //     await new Promise(r => setTimeout(r, 2000));
            // }
            //查找 aria-label="同意（关闭对话框并同意免责声明）" 的button 并且点击



            if (image) {
                uploadResults = await uploadGeminiAttachments(image, log,
                    localTest ? { timeoutMs: 60000, acceptDisclaimer: false } : {});
                const failed = uploadResults.find(result => result.status !== 'confirmed');
                if (failed) throw new Error(failed.error || `附件 ${failed.filename} 上传确认超时`);
            }
            // return {status: "success", message: "任务完成"};
            // Step 5: 发送文字
            console.log("2/5 正在发送...");
            if(log) log.innerText = "2/5 正在发送...";

            // 额外缓冲：Gemini 前端渲染缩略图需要时间
            await new Promise(r => setTimeout(r, 5000));
            const usesModernComposer = Boolean(document.querySelector('[data-chat-composer-dock] [data-test-id="prompt-input"]'));
            modernImageFlow = action === "generate_image" && usesModernComposer;
            if (action === "generate_image" && ratios) await selectGeminiImageAspectRatio(ratios);
            if (action === "generate_video" && usesModernComposer) {
                previousVideoReplyKeys = new Set(getModernReplyBlocks().map(getModernVideoReplyKey));
                checkBlankReply = watchForBlankVideoReply(task_id, getLatestGeminiVideoTurn()?.id, localTest);
            }
            waitForNewImage = action === "generate_image" && (localTest || modernImageFlow);
            previousReplies = action === "generate_image" ? new Set(getImageReplyBlocks(modernImageFlow)) : undefined;
            await sendPrompt(text);
            checkBlankReply?.();

            // Step 6: 等待回答
            console.log(`3/5 等待回答... [Action: ${action}]`);
            if(log) log.innerText = "3/5 等待回答...";

            // 缓冲：让 Stop 按钮先出现
            await new Promise(r => setTimeout(r, 3000));

        }

        let is_finnal = false;
        
        let return_data = null;
        let return_message = null;
        let videoReplyKey;

        if (action === "generate_video") {
            // 视频需要使用超长、定制的监控逻辑 (15分钟)
            const videoResult = await waitForVideoReady(resumeVideo?.remainingMs ?? 900000, previousVideoReplyKeys, {
                turnId: resumeVideo?.turnId, checkBlankReply
            });
            
            if (videoResult.status === 'error') {
                throw new Error(videoResult.data || "生成视频失败"); // 直接抛出错误文字
            } else if (videoResult.status === 'timeout') {
                throw new Error("任务超时 (视频生成等待超过 15 分钟)");
            } else if (videoResult.status === 'success') {
                is_finnal = true;
                return_data = videoResult.data;
                videoReplyKey = videoResult.replyKey;
            }
        } else if (!waitForNewImage) {
            // 旧版图片和文本使用常规监听
            is_finnal = await waitForReplyComplete(undefined, previousReplies);
        }

        const currentUrl = window.location.href;
        const appMatch = currentUrl.match(/\/app\/([a-zA-Z0-9]+)/);
        if (appMatch && appMatch[1]) {
           urlId = appMatch[1];
           console.log(`🔗 提取到对话 URL ID: ${urlId}`);
        }
        if (!is_finnal && !waitForNewImage) throw new Error("任务超时 (生成等待失败)");

        // ==========================================
        // 2. 抓取结果
        // ==========================================
        console.log("4/5 处理结果...");
        if (log) log.innerText = waitForNewImage ? "正在等待 Gemini 生成图片…" : "4/5 处理结果...";
        
        if (action === "generate_image") {
            const imageResult = await getLatestReplyImages(task_id,
                waitForNewImage ? { previousReplies, modernOnly: modernImageFlow } : undefined);
            if (imageResult.status === "error") {
                throw new Error(imageResult.data || "show-生成图片失败,请重试。"); // 直接抛出错误文字
            } else if (imageResult.status === "success") {
                return_data = imageResult.data;
                return_message = imageResult.message;
                console.log("🎉 任务完成！提取了图片:", imageResult.data ? imageResult.data.length : 0, "张");
            }
        } else if (action === "generate_text") {
            // 文本处理：获取最后一条消息的 HTML
            await new Promise(r => setTimeout(r, 1000)); // 基础缓冲
            const responseBlocks = document.querySelectorAll('message-content');
            if (responseBlocks.length > 0) {
                 const lastBlock = responseBlocks[responseBlocks.length - 1];
                 return_data = lastBlock.innerHTML;
            } else {
                throw new Error("获取回复数据为空或出错");
            }
            console.log("🎉 任务完成！提取了文本/HTML");
        } else if (action === "generate_video") {
            // 视频处理：获取最后一条消息的内容
            console.log("🎉 任务完成！...等待下载");
        }

        if (localTest) return { images: return_data, uploadResults, videoReplyKey };

        // ==========================================
        // 3. 发送成功消息给 Background
        // ==========================================
        await new Promise((resolve, reject) => {
            chrome.runtime.sendMessage(
              {
                action: "task_completed",
                data: return_data,
                task_id: task_id,
                message: return_message,
                task_action: action, // 告诉 background 当前是什么任务
                url_id: urlId, // 携带提取到的 URL ID
                error: null, // 明确表示没有错误
              },
              (response) => {
                if (chrome.runtime.lastError) {
                  console.warn("通信错误:", chrome.runtime.lastError.message);
                  // 通信错误通常不影响 Python 接收（只要 bg 没死），resolve 即可
                  resolve();
                } else {
                  console.log("✅ Background 已确认收到数据");
                  resolve();
                }
              }
            );
        });
        taskCompletionSent = true;

        // Keep the panel in the downloading state until the background
        // interceptor has been armed and Gemini's action has been clicked.
        if (action === "generate_image") {
            if (log) log.innerText = "📥 正在触发图片下载...";
            if (!await downloadImage(task_id, modernImageFlow, previousReplies)) {
                throw new Error("未能触发图片下载按钮");
            }
        } else if (action === "generate_video") {
            if (log) log.innerText = "📥 正在触发视频下载...";
            if (!await downloadVideo(task_id, videoReplyKey)) {
                throw new Error("未能触发视频下载按钮");
            }
        }

        if(log) log.innerText = "✅ 完成! 任务ID: " + task_id;
    } catch (err) {
        console.error("❌ 任务失败:", err);
        if(log) log.innerText = "❌ 错误: " + err.message;

        if (localTest) throw err;

        // task_completed above already carries the generated result. Do not
        // send a second, contradictory completion message if its download
        // action could not be armed; the background can recover or time out.
        if (taskCompletionSent) return;

        // ==========================================
        // 4. 发送错误消息给 Background (新增)
        // ==========================================
        // 即使失败，也要告诉 Python 解锁 task_id
        chrome.runtime.sendMessage({ 
            action: "task_completed", 
            data: null,
            message: null,
            task_id: task_id,
            task_action: action, 
            url_id: urlId, // 携带提取到的 URL ID
            error: err.message
        });
    } finally {
        if (action === "generate_video") activeVideoReplyTasks.delete(task_id);
    }
}

async function uploadGeminiAttachments(attachments, log, options = {}) {
    const results = [];
    for (const [index, attachment] of attachments.entries()) {
        let filename = attachment?.name || `附件 ${index + 1}`;
        if (log) log.innerText = `正在上传第 ${index + 1}/${attachments.length} 个附件…`;

        await new Promise(resolve => setTimeout(resolve, 1000));
        let result;
        try {
            let file = attachment;
            if (typeof attachment === 'string') {
                const mimeType = extractMimeFromBase64(attachment) || 'image/png';
                const name = mimeType.startsWith('video/') ? `video ${index + 1}.mp4` : `image ${index + 1}.png`;
                const info = inferImageFileInfo(attachment, name);
                filename = info.filename;
                file = base64ToFile(attachment, filename, info.mimeType);
            }
            result = await uploadGeminiAttachment(file, options);
        } catch (error) {
            result = { status: 'error', error: error.message };
        }
        results.push({ filename, ...result });
        console.log('📎 附件上传结果', results[results.length - 1]);
        if (result.status !== 'confirmed') break;
        if (index < attachments.length - 1) await new Promise(resolve => setTimeout(resolve, 1000));
    }
    return results;
}

async function showGeminiVideoTestResult(result) {
    const log = document.getElementById('status-log');
    const output = document.getElementById('gemini-test-output');

    const reply = findVideoReplyBlock(result.videoReplyKey);
    if (!reply) throw new Error('找不到本轮视频回复');
    const source = getVideoSource(reply.querySelector('video'));

    output.replaceChildren();
    if (source) {
        const preview = document.createElement('video');
        preview.src = source;
        preview.controls = true;
        preview.preload = 'metadata';
        preview.style.cssText = 'display:block;max-width:100%;max-height:140px;margin-top:8px';
        output.append(preview);
    }
    log.innerText = result.uploadResults.length ? '✅ 测试图片已上传，已取得视频。' : '✅ 已从原对话取得视频。';
    if (result.uploadResults.length) console.table(result.uploadResults);
}

function findLatestDownloadTestReply(hasMedia) {
    const replies = document.querySelectorAll(`${GEMINI_MODERN_RESPONSE_SELECTOR}, message-content`);
    return Array.from(replies).reverse().find(reply => {
        const modern = reply.closest(GEMINI_MODERN_RESPONSE_SELECTOR);
        if (modern && (modern !== reply || modern.getAttribute('data-turn-status') !== 'settled')) return false;
        return hasMedia(reply);
    });
}

function appendGeminiDownloadTestButtons(output, log, buttonStyle) {
    const clearWellbeingNotice = createWellbeingNoticeDismissal();
    const hasImage = reply => getReplyBlockImages(reply).length > 0;
    const hasVideo = reply => Boolean(getVideoSource(reply.querySelector('video')));
    const tests = [
        ['测试图片右上角下载', hasImage, async reply => {
            const button = await findImageOverflowDownloadButton(reply);
            if (!button?.isConnected) return false;
            button.click();
            return true;
        }],
        ['测试视频直接下载', hasVideo, reply => {
            const button = findVideoDownloadButton(reply);
            if (!button) return false;
            button.click();
            return true;
        }],
        ['测试图片底部下载', hasImage, clickImageReplyMenuDownload],
        ['测试视频底部下载', hasVideo, clickVideoReplyMenuDownload]
    ];
    const downloadButtons = tests.map(([label, hasMedia, clickDownload]) => {
        const download = document.createElement('button');
        download.type = 'button';
        download.textContent = label;
        download.style.cssText = buttonStyle;
        download.onclick = async () => {
            downloadButtons.forEach(button => { button.disabled = true; });
            log.innerText = label + '…';
            try {
                if (!await clearWellbeingNotice()) throw new Error('休息提示仍未关闭');
                const reply = findLatestDownloadTestReply(hasMedia);
                if (!reply) throw new Error('当前对话里没有已生成的对应媒体');
                if (!await clickDownload(reply)) {
                    throw new Error('找不到该回复的下载按钮');
                }
                log.innerText = '✅ ' + label + '已触发，请查看浏览器下载记录。';
            } catch (error) {
                log.innerText = label + '失败：' + error.message;
            } finally {
                downloadButtons.forEach(button => { button.disabled = false; });
            }
        };
        return download;
    });
    output.append(...downloadButtons);
}

function setGeminiTestButtonsDisabled(disabled) {
    document.getElementById('btn-test-image').disabled = disabled;
    document.getElementById('btn-test-video').disabled = disabled;
}

async function typeAndSendTest(event) {
    const action = event.currentTarget.dataset.action;
    const log = document.getElementById('status-log');
    const output = document.getElementById('gemini-test-output');
    setGeminiTestButtonsDisabled(true);
    try {
        output.replaceChildren();
        if (action === 'generate_image') {
            const result = await typeAndSend(
                '生成一张 3:4 的竖版图片，蓝色背景中央有一个金色圆形。请直接生成图片。',
                0, [], false, 'generate_image', 'Neon', false, undefined, { localTest: true, ratios: '3:4' }
            );
            for (const source of result.images) {
                const preview = document.createElement('img');
                preview.src = source;
                preview.alt = '测试生成的图片';
                preview.style.cssText = 'display:block;max-width:100%;max-height:240px;margin-top:8px';
                output.append(preview);
            }
            log.innerText = `✅ 已取得 ${result.images.length} 张测试图片。`;
            return;
        }

        log.innerText = '正在准备视频参考图…';
        const canvas = document.createElement('canvas');
        canvas.width = 256;
        canvas.height = 448;
        const context = canvas.getContext('2d');
        context.fillStyle = '#3565a9';
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.fillStyle = '#f2c66d';
        context.beginPath();
        context.arc(128, 224, 72, 0, Math.PI * 2);
        context.fill();
        const png = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
        if (!png) throw new Error('无法创建测试图片');
        const files = [new File([png], 'test-reference.png', { type: 'image/png' })];
        const result = await typeAndSend(
            '参考上传的图片，制作一段 9:16 的竖屏视频。保留蓝色背景，让金色圆形缓慢升起。请直接生成视频。',
            0, files, false, 'generate_video', 'Neon', false, '9:16', { localTest: true }
        );
        await showGeminiVideoTestResult(result);
    } catch (error) {
        log.innerText = '测试失败：' + error.message;
        console.error('Gemini 测试失败', error);
    } finally {
        setGeminiTestButtonsDisabled(false);
    }
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === "health_check") {
        sendResponse({ success: true, page: "gemini" });
        return false;
    }

    if (request.action === "resume_gemini_video_reply") {
        const { task_id, path, turnId, remainingMs, localTest } = request;
        if (window.location.pathname !== path || !turnId || !(remainingMs > 0)) {
            sendResponse({ success: false });
            return false;
        }
        if (!activeVideoReplyTasks.has(task_id)) {
            if (localTest) {
                createPanel();
                setGeminiTestButtonsDisabled(true);
            }
            const resumedTask = typeAndSend(undefined, task_id, undefined, false, "generate_video", undefined, false, undefined, {
                localTest, resumeVideo: { turnId, remainingMs }
            });
            if (localTest) {
                void resumedTask.then(showGeminiVideoTestResult).catch(error => {
                    document.getElementById('status-log').innerText = '测试失败：' + error.message;
                }).finally(() => { setGeminiTestButtonsDisabled(false); });
            }
        }
        sendResponse({ success: true });
        return false;
    }

    if (request.action === "type_and_send") {
        console.log("⌨️ [Content] 收到输入任务:", request.text);
        console.log("⌨️ [Content] 收到任务ID:", request.task_id);
        console.log("⌨️ [Content] 收到任务类型:", request.task_action, "模型:", request.task_model);
        (async () => {
            await typeAndSend(request.text, request.task_id, request.image, request.is_continue, request.task_action,
                request.task_model, !!request.use_preloaded_tab, request.targetRatio || "9:16", { ratios: request.ratios });
            sendResponse({ success: true });
        })();
        return true;
    }

    if (request.action === "prepare_gemini_image_preload") {
        console.log("🖼️ [Content] 收到 Gemini 图片预加载请求");
        (async () => {
            try {
                const result = await prepareGeminiImagePreload();
                sendResponse(result || { success: true });
            } catch (err) {
                console.error("❌ Gemini 图片预加载失败:", err);
                sendResponse({ success: false, error: err.message });
            }
        })();
        return true;
    }
});


// ==========================================
// 6. UI 控制面板
// ==========================================
function createPanel() {
    if (document.getElementById('gemini-test-panel')) return;
    const div = document.createElement('div');
    div.id = 'gemini-test-panel';
    const buttonStyle = 'width:100%;padding:8px;background:#8ab4f8;border:none;border-radius:4px;cursor:pointer;color:#202124;font-weight:bold';
    div.innerHTML = `
        <div style="position:fixed; bottom:80px; right:20px; z-index:99999; background:#202124; padding:15px; border-radius:8px; border:1px solid #5f6368; color:white; font-family:sans-serif; width:220px; box-shadow:0 4px 12px rgba(0,0,0,0.5);">
            <h3 style="margin:0 0 10px 0; font-size:14px; color:#e8eaed;">Gemini 全自动机器人</h3>
            <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
                <button type="button" id="btn-test-image" data-action="generate_image" style="${buttonStyle}">测试图片</button>
                <button type="button" id="btn-test-video" data-action="generate_video" style="${buttonStyle}">测试视频</button>
            </div>
            <div id="gemini-download-tests" style="display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-top:8px"></div>
            <div id="gemini-test-output" style="max-height:260px;overflow-y:auto"></div>
           
            <div id="status-log" style="margin-top:10px; font-size:12px; color:#9aa0a6;">就绪</div>
        </div>
    `;
    document.body.appendChild(div);
    document.getElementById('btn-test-image').onclick = typeAndSendTest;
    document.getElementById('btn-test-video').onclick = typeAndSendTest;
    appendGeminiDownloadTestButtons(document.getElementById('gemini-download-tests'),
        document.getElementById('status-log'), buttonStyle);
}

// 启动面板
setTimeout(createPanel, 2000);
