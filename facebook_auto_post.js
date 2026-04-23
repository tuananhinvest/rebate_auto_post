//"C:\Program Files\Google\Chrome\Application\chrome.exe" ^
//--remote-debugging-port=9333 ^
//--user-data-dir="C:\chrome-debug\fb-profile"

const puppeteer = require('puppeteer-core');
const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
require('dotenv').config();

const dbConfig = {
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD, 
    database: process.env.DB_DATABASE
};

async function sleep(ms) {
    return new Promise(r => setTimeout(r, ms));
}

// ===== LOGIN =====
async function checkLoginFacebook(page) {
    await page.goto('https://www.facebook.com/', {
        waitUntil: 'networkidle2'
    });

    await sleep(3000);

    const isLoginButton = await page.evaluate(() => {
        const btns = Array.from(document.querySelectorAll('span'));
        return btns.some(el => el.innerText.trim() === 'Đăng nhập');
    });

    return !isLoginButton;
}

async function connectFacebook() {
    try {
        const browser = await puppeteer.connect({
            browserURL: 'http://127.0.0.1:9222',
            defaultViewport: null
        });

        console.log('✅ Connected Chrome');

        const pages = await browser.pages();

        const lastPage = pages[pages.length - 1];
        
        for (const p of pages) {
            const url = p.url();

            // 👉 BỎ QUA TAB KHÔNG ĐÓNG ĐƯỢC
            if (
                url.startsWith('chrome://') ||
                url.startsWith('devtools://') ||
                url.startsWith('chrome-extension://')
            ) {
                console.log('⏭️ Skip:', url);
                continue;
            }

            if (p !== lastPage) {
                console.log('👉 Closing:', url);
                await p.close();
                await sleep(500);
            }
        }
        
        const page = await browser.newPage();

        return { page };

    } catch (e) {
        console.error('❌ Không connect được Chrome:', e.message);
        throw e;
    }
}

// ===== GET DATA =====
async function getFacebookArticles() {
    const conn = await mysql.createConnection(dbConfig);

    const [rows] = await conn.execute(`
        SELECT id, article
        FROM rb_content
        WHERE facebook_status = 0
        AND \`group\` = ?
        ORDER BY id DESC
        LIMIT 10
    `, ['-1003772667019']);

    await conn.end();
    return rows;
}

// ===== UPDATE STATUS =====
async function markFacebookDone(id) {
    const conn = await mysql.createConnection(dbConfig);

    await conn.execute(`
        UPDATE rb_content
        SET facebook_status = 1
        WHERE id = ?
    `, [id]);

    await conn.end();

    console.log(`✅ Updated facebook_status ID ${id}`);
}

async function findFileInput(page) {
    const frames = page.frames();

    for (const frame of frames) {
        const input = await frame.$('input[type="file"]');
        if (input) return input;
    }
    return null;
}

async function handleReloadDialog(page) {
    page.on('dialog', async dialog => {
        const msg = dialog.message();

        if (msg.includes('Tải lại') || msg.includes('reload')) {
            console.log('🔄 Phát hiện dialog reload');

            await dialog.accept();
        } else {
            console.log('⚠️ Dialog khác:', msg);
            await dialog.dismiss(); // hoặc accept tùy bạn
        }
    });
}

async function uploadFacebookImage(page, articleId) {
    try {
        const imagePath = path.join(__dirname, 'photo', `${articleId}-1003772667019.jpg`);

        if (!fs.existsSync(imagePath)) {
            console.log('❌ Không có ảnh → bỏ bài');
            return false;
        }

        // ⚠️ BẮT file chooser ĐÚNG CÁCH
        const [fileChooser] = await Promise.all([
            page.waitForFileChooser(),
            page.click('[aria-label="Chọn thêm ảnh."]') // phải là click thật
        ]);

        // Upload file
        await fileChooser.accept([imagePath]);

        console.log('📸 Upload ảnh thành công (fileChooser)');

        await sleep(3000);

        return true;

    } catch (err) {
        console.log('❌ Lỗi upload ảnh:', err.message);
        return false;
    }
}


async function inputFacebookContent(page, content) {
    try {
        const editor = await page.waitForSelector('[contenteditable="true"]', {
            timeout: 10000
        });

        if (!editor) {
            console.log('❌ Không tìm thấy editor');
            return false;
        }

        await editor.click();

        await page.evaluate((text) => {
            const el = document.querySelector('[contenteditable="true"]');
            el.focus();

            const dataTransfer = new DataTransfer();
            dataTransfer.setData('text/plain', text);

            const event = new ClipboardEvent('paste', {
                clipboardData: dataTransfer,
                bubbles: true
            });

            el.dispatchEvent(event);
        }, content);

        await page.keyboard.press(' ');
        await page.keyboard.press('Backspace');

        console.log('✍️ Đã nhập nội dung');

        return true;

    } catch (err) {
        console.log('❌ Lỗi nhập nội dung:', err.message);
        return false;
    }
}

// ===== POST =====
async function postOneFacebook(page, article) {
    console.log(`📝 FB Đăng ID ${article.id}`);

    await page.goto('https://business.facebook.com/latest/composer/?asset_id=287755947762680', {
        waitUntil: 'networkidle2'
    });

    await sleep(5000);

    const content = article.article;

    // ===== INPUT CONTENT =====
    const okContent = await inputFacebookContent(page, content);

    if (!okContent) {
        console.log('❌ Fail content → bỏ bài');
        return false;
    }

    // ===== UPLOAD IMAGE =====
    const okImage = await uploadFacebookImage(page, article.id);

    if (!okImage) {
        console.log('❌ Không có ảnh hoặc upload fail → KHÔNG đăng');
        return false;
    }

    // ===== CLICK ĐĂNG =====
    const postBtn = await page.evaluateHandle(() => {
        const els = Array.from(document.querySelectorAll('div[role="button"]'));
        return els.find(el => el.innerText.trim() === 'Đăng');
    });

    if (!postBtn) {
        console.log('❌ Không tìm thấy nút Đăng');
        return false;
    }

    await postBtn.click();

    console.log('🚀 Đã click Đăng');

    await sleep(5000);

    await markFacebookDone(article.id);

    return true;
}

// ===== MAIN FLOW =====
async function runFacebookBot() {
    const { page } = await connectFacebook();

    await handleReloadDialog(page);

    console.log('🚀 Bắt đầu đăng Facebook');

    // ✅ CHECK LOGIN TRƯỚC
    const isLogged = await checkLoginFacebook(page);

    if (!isLogged) {
        console.log('❌ FB chưa login → vui lòng đăng nhập');
        return;
    }

    const articles = await getFacebookArticles();

    if (!articles.length) {
        console.log('❌ Không có bài FB');
        return;
    }

    for (const article of articles) {
        const success = await postOneFacebook(page, article);

        if (success) {
            console.log('🎯 FB DONE → nghỉ');
            await sleep(60 * 60000);
            break;
        }
    }
}

// ===== LOOP =====
(async () => {
    while (true) {
        try {
            await runFacebookBot(); // FB
        } catch (err) {
            console.error('❌ ERROR:', err.message);
        }

        console.log('⏳ Chờ 60s...');
        await sleep(60000);
    }
})();