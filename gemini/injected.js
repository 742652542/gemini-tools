(function() {
    console.log("🚀 [Injected] 网络监听器已启动 (XHR / Fetch)");

    const originalXHROpen = XMLHttpRequest.prototype.open;
    const originalXHRSend = XMLHttpRequest.prototype.send;
    const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
    const originalFetch = window.fetch;
    const uploadRequests = new WeakMap();

    function isGeminiUploadPost(method, url) {
        if (String(method).toUpperCase() !== 'POST') return false;
        try {
            const requestUrl = new URL(url, window.location.href);
            return requestUrl.origin === 'https://push.clients6.google.com' &&
                requestUrl.pathname === '/upload/';
        } catch {
            return false;
        }
    }

    function reportFinalUpload(status, uploadStatus, command, transport) {
        if (status < 200 || status >= 300) return;
        const final = uploadStatus
            ? uploadStatus.trim().toLowerCase() === 'final'
            : /(?:^|,)\s*finalize\s*(?:,|$)/i.test(command || '');
        if (!final) return;

        window.dispatchEvent(new CustomEvent('GEMINI_UPLOAD_FINALIZED', {
            detail: { status, transport }
        }));
    }

    XMLHttpRequest.prototype.setRequestHeader = function(name, value) {
        const result = originalSetRequestHeader.apply(this, arguments);
        const request = uploadRequests.get(this);
        if (request && String(name).toLowerCase() === 'x-goog-upload-command') {
            request.command = [request.command, value].filter(Boolean).join(',');
        }
        return result;
    };

    window.fetch = function(input, init) {
        const result = originalFetch.apply(this, arguments);
        const method = init?.method ?? input?.method ?? 'GET';
        if (!isGeminiUploadPost(method, input?.url ?? input)) return result;

        const command = new Headers(init?.headers ?? input?.headers).get('x-goog-upload-command');
        return result.then(response => {
            reportFinalUpload(response.status, response.headers.get('x-goog-upload-status'), command, 'Fetch');
            return response;
        });
    };

    const originalCreateObjectURL = URL.createObjectURL;
    //     // 1. 标记目标请求
    // XMLHttpRequest.prototype.open = function(method, url) {
    //     // 【修改点】按照你的要求，监听 blob 协议的本地链接
    //     // console.log ("监听链接:", url);
    //     if (url && typeof url === 'string' && url.includes('blob:https://gemini.google.com/')) {
    //         console.log("📷 [Injected] 捕获到 Blob 请求初始化:", url);
    //         window.dispatchEvent(new CustomEvent('GEMINI_UPLOAD_COMPLETE'));
    //         // this._isGeminiBlobTarget = true;
          
    //     }
    //     return originalXHROpen.apply(this, arguments);
    // };

    // 1. 标记目标请求
    XMLHttpRequest.prototype.open = function(method, url) {
        // Google 图片上传接口特征
        if (url && typeof url === 'string' && url.includes('push.clients6.google.com/upload/')) {
            this._isGeminiUpload = true;
            // console.log("📷 [Injected] 捕获到上传请求初始化...");
        }
        const result = originalXHROpen.apply(this, arguments);
        uploadRequests.delete(this);
        if (isGeminiUploadPost(method, url)) uploadRequests.set(this, { command: '' });
        return result;
    };

    // 2. 监听请求完成
    XMLHttpRequest.prototype.send = function(body) {
        const request = uploadRequests.get(this);
        if (request) {
            this.addEventListener('loadend', () => {
                if (uploadRequests.get(this) !== request) return;
                reportFinalUpload(this.status, this.getResponseHeader('x-goog-upload-status'), request.command, 'XHR');
            }, { once: true });
        }
        if (this._isGeminiUpload && !document.querySelector('[data-chat-composer-dock] [data-test-id="prompt-input"]')) {
            this.addEventListener('load', function() {
                this._isGeminiUpload = false;
                if (this.status === 200) {
                    console.log("✅ [Injected] 附件上传服务器确认成功 (200 OK)");
                    // 广播事件给 content.js
                    // --- 监听 URL.createObjectURL (捕获 Blob 生成瞬间) ---
                    let blob_count = 0
                    URL.createObjectURL = function(blob) {
                        const url = originalCreateObjectURL.apply(this, arguments);
                        console.log("🔨 [Injected] 生成了新的 Blob URL:", url);
                        // 这里通常不需要判断 url 字符串包含什么，因为刚生成的肯定符合当前域
                        // 图片会生成多个预览 Blob；视频只需等待首个视频 Blob。
                        if (blob && blob.type && blob.type.startsWith('image/')) {
                            blob_count  += 1
                            console.log("📷 捕获到图片 Blob 生成:", blob_count);
                            // 这里可以触发你的事件
                            // window.dispatchEvent(new CustomEvent('GEMINI_UPLOAD_COMPLETE'));
                            if  (blob_count > 1) {
                                window.dispatchEvent(new CustomEvent('GEMINI_UPLOAD_COMPLETE'));
                            }
                        } else if (blob && blob.type && blob.type.startsWith('video/')) {
                            console.log("🎬 捕获到视频 Blob 生成:", blob.type);
                            window.dispatchEvent(new CustomEvent('GEMINI_UPLOAD_COMPLETE'));
                        }

                        return url;
                    };
                } else {
                    console.error("❌ [Injected] 图片上传失败", this.status);
                }
            });
        }
        return originalXHRSend.apply(this, arguments);
    };
})();


// console.log("🚀 [Injected] 网络监听器已启动 (XHR Only - Blob Mode)");

//     const originalXHROpen = XMLHttpRequest.prototype.open;
//     const originalXHRSend = XMLHttpRequest.prototype.send;

//     // 1. 标记目标请求
//     XMLHttpRequest.prototype.open = function(method, url) {
//         // 【修改点】按照你的要求，监听 blob 协议的本地链接
//         if (url && typeof url === 'string' && url.includes('blob:https://gemini.google.com/')) {
//             window.dispatchEvent(new CustomEvent('GEMINI_UPLOAD_COMPLETE'));
//             // this._isGeminiBlobTarget = true;
//             // console.log("📷 [Injected] 捕获到 Blob 请求初始化:", url);
//         }
//         return originalXHROpen.apply(this, arguments);
//     };

    // 2. 监听请求完成
    // XMLHttpRequest.prototype.send = function(body) {
    //     if (this._isGeminiBlobTarget) {
    //         this.addEventListener('load', function() {
    //             // 重置标记，避免污染
    //             this._isGeminiBlobTarget = false;
                
    //             // Blob 资源读取成功通常返回 200
    //             if (this.status === 200) {
    //                 console.log("✅ [Injected] Blob 资源加载完成 (视为上传成功)");
    //                 // 广播事件给 content.js
    //                 window.dispatchEvent(new CustomEvent('GEMINI_UPLOAD_COMPLETE'));
    //             } else {
    //                 console.error("❌ [Injected] Blob 资源加载失败", this.status);
    //             }
    //         });
    //     }
    //     return originalXHRSend.apply(this, arguments);
    // };
