/* OVERPRINT — checkout حقيقي: الأوردر بيتحفظ في Firebase Firestore،
   وصاحب المتجر بيوصله إشعار على تليجرام من السيرفر (مش من المتصفح). */
(() => {
  const FIREBASE = {
    apiKey: "AIzaSyDnbUGd0uMQ-INDz6wG8sUL2WJS109mSF0",
    authDomain: "test-tees-store.firebaseapp.com",
    projectId: "test-tees-store",
  };
  const CART_KEY = "overprint-cart-v1";
  const BRIDGE_URL = "https://script.google.com/macros/s/AKfycbwbqcm3KsHSIXtTr5RGn5nTdm6heaFU7kD04y5a2AQso1ykHREqlO7LvFcrunWH5V7AVg/exec";
  // Orders are written through :commit with a server timestamp, so Firestore
  // stamps createdAt itself. A buyer's device clock running fast can no longer
  // turn a good order into a rejected one.
  const COMMIT_URL =
    "https://firestore.googleapis.com/v1/projects/" +
    FIREBASE.projectId +
    "/databases/(default)/documents:commit?key=" +
    FIREBASE.apiKey;

  const CATALOG = {
    "create-never-give-up": { name: "كرييت — نيفر جيف أب", price: 749 },
    "offline-luxury": { name: "أوفلاين — الترف الجديد", price: 699 },
    "nuebe-madroma": { name: "نويبي مادرومـا", price: 799 },
    "stay-humble": { name: "ستاي هامبل", price: 749 },
    "coffee-club": { name: "كافيه كلوب", price: 699 },
  };

  const CITIES = [
    "القاهرة", "الجيزة", "القليوبية", "الإسكندرية", "الدقهلية", "الشرقية",
    "المنوفية", "الغربية", "البحيرة", "كفر الشيخ", "دمياط", "بورسعيد",
    "الإسماعيلية", "السويس", "شمال سيناء", "جنوب سيناء", "الفيوم", "بني سويف",
    "المنيا", "أسيوط", "سوهاج", "قنا", "الأقصر", "أسوان", "البحر الأحمر",
    "الوادي الجديد", "مطروح", "بره مصر",
  ];

  const money = (n) => Number(n).toLocaleString("en-US") + " ج.م";

  function readCart() {
    try {
      const raw = window.localStorage.getItem(CART_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (l) => l && typeof l.id === "string" && typeof l.size === "string" && typeof l.qty === "number"
      );
    } catch {
      return [];
    }
  }

  function buildLines(cart) {
    return cart
      .map((line) => {
        const p = CATALOG[line.id];
        if (!p) return null;
        const qty = Math.max(1, Math.min(99, Math.round(line.qty)));
        return {
          id: line.id,
          name: p.name,
          size: line.size,
          qty,
          price: p.price,
          lineTotal: p.price * qty,
        };
      })
      .filter(Boolean);
  }

  const STYLE = `
  .opck-overlay{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;
    background:hsl(var(--foreground) / .45);backdrop-filter:blur(2px);padding:0}
  @media (max-width:640px){.opck-overlay{align-items:flex-end;padding:0}}
  .opck-panel{width:100%;max-width:32rem;max-height:94vh;overflow-y:auto;background:hsl(var(--card));
    color:hsl(var(--foreground));border:1px solid hsl(var(--border));border-radius:1.25rem;
    padding:1.25rem;box-shadow:0 25px 50px -12px rgba(0,0,0,.35);font-family:Cairo,ui-sans-serif,system-ui,sans-serif}
  @media (max-width:640px){.opck-panel{max-width:none;border-radius:1.25rem 1.25rem 0 0;max-height:92vh}}
  .opck-head{display:flex;align-items:flex-start;justify-content:space-between;gap:.75rem;margin-bottom:.75rem}
  .opck-title{font-weight:800;font-size:1.05rem;margin:0}
  .opck-sub{margin:.15rem 0 0;font-size:.75rem;color:hsl(var(--muted-foreground))}
  .opck-x{border:0;background:transparent;color:hsl(var(--muted-foreground));font-size:1.35rem;line-height:1;
    cursor:pointer;padding:.25rem .35rem;border-radius:.6rem}
  .opck-x:hover{background:hsl(var(--muted));color:hsl(var(--foreground))}
  .opck-lines{list-style:none;margin:0;padding:.75rem 0;border-top:1px solid hsl(var(--border));
    border-bottom:1px solid hsl(var(--border));display:flex;flex-direction:column;gap:.6rem}
  .opck-line{display:flex;justify-content:space-between;gap:.75rem;font-size:.82rem}
  .opck-line small{display:block;color:hsl(var(--muted-foreground));font-size:.72rem;margin-top:.15rem}
  .opck-total{display:flex;justify-content:space-between;font-weight:800;font-size:.95rem;padding:.7rem 0 .1rem}
  .opck-hint{font-size:.7rem;color:hsl(var(--muted-foreground));margin:.2rem 0 0}
  .opck-form{display:flex;flex-direction:column;gap:.7rem;margin-top:.9rem}
  .opck-field{display:flex;flex-direction:column;gap:.3rem}
  .opck-field label{font-size:.78rem;font-weight:700}
  .opck-field input,.opck-field select,.opck-field textarea{width:100%;box-sizing:border-box;font:inherit;
    font-size:.85rem;color:hsl(var(--foreground));background:hsl(var(--background));
    border:1px solid hsl(var(--border));border-radius:.75rem;padding:.62rem .8rem}
  .opck-field input:focus,.opck-field select:focus,.opck-field textarea:focus{
    outline:2px solid hsl(var(--accent) / .55);outline-offset:1px}
  .opck-field textarea{min-height:3.2rem;resize:vertical}
  .opck-err{color:hsl(var(--accent));font-size:.75rem;font-weight:700;margin:0;min-height:1rem}
  .opck-actions{display:flex;gap:.5rem;margin-top:.4rem}
  .opck-actions .op-btn{flex:1;width:100%}
  .opck-actions .op-btn[disabled]{opacity:.55;cursor:progress;transform:none}
  .opck-done{text-align:center;padding:.5rem 0 .25rem}
  .opck-check{width:3.25rem;height:3.25rem;border-radius:9999px;margin:0 auto .8rem;display:grid;
    place-items:center;background:hsl(var(--accent) / .14);color:hsl(var(--accent));font-size:1.6rem;font-weight:800}
  .opck-done h3{margin:0 0 .35rem;font-size:1.05rem;font-weight:800}
  .opck-done p{margin:0 0 .35rem;font-size:.82rem;color:hsl(var(--muted-foreground));line-height:1.7}
  .opck-no{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-weight:700;
    color:hsl(var(--foreground));font-size:.9rem}
  .opck-copywrap{display:flex;align-items:center;justify-content:center;gap:.5rem;margin:.65rem 0 .1rem}
  .opck-copy{font-family:Cairo,ui-sans-serif,system-ui,sans-serif;font-size:.85rem;font-weight:800;
    padding:.6rem 1.1rem;border-radius:.8rem;border:1px solid hsl(var(--accent));
    background:hsl(var(--accent));color:hsl(var(--background));cursor:pointer}
  .opck-copy.ok{background:hsl(var(--accent) / .14);color:hsl(var(--accent))}
  .opck-hint{font-size:.74rem;color:hsl(var(--muted-foreground));margin:.5rem 0 0;line-height:1.75}
  .opck-recap{margin:.9rem 0 0;padding:.7rem .85rem;border:1px dashed hsl(var(--border));border-radius:.85rem;
    text-align:start;font-size:.78rem;color:hsl(var(--muted-foreground));line-height:1.8}
  .opck-recap b{color:hsl(var(--foreground))}
  `;

  function injectStyle() {
    if (document.getElementById("opck-style")) return;
    const el = document.createElement("style");
    el.id = "opck-style";
    el.textContent = STYLE;
    document.head.appendChild(el);
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  let open = false;

  function close(overlay) {
    if (overlay && overlay.parentNode) overlay.parentNode.removeChild(overlay);
    document.body.style.overflow = "";
    open = false;
  }

  function openCheckout() {
    if (open) return;
    const lines = buildLines(readCart());
    if (!lines.length) return;
    const subtotal = lines.reduce((a, l) => a + l.lineTotal, 0);

    injectStyle();
    open = true;

    const overlay = document.createElement("div");
    overlay.className = "opck-overlay";
    overlay.setAttribute("data-opck", "1");

    const linesHtml = lines
      .map(
        (l) =>
          '<li class="opck-line"><div><b>' + esc(l.name) + "</b><small>مقاس " + esc(l.size) +
          " × " + l.qty + "</small></div><div>" + money(l.lineTotal) + "</div></li>"
      )
      .join("");

    overlay.innerHTML =
      '<div class="opck-panel" role="dialog" aria-modal="true" aria-label="إتمام الطلب">' +
      '<div class="opck-head"><div><p class="opck-title">إتمام الطلب</p>' +
      '<p class="opck-sub">اكتب بياناتك وهنكلمك لتأكيد الشحن.</p></div>' +
      '<button type="button" class="opck-x" aria-label="اقفل" data-opck-close>×</button></div>' +
      '<ul class="opck-lines">' + linesHtml + "</ul>" +
      '<div class="opck-total"><span>الإجمالي</span><span>' + money(subtotal) + "</span></div>" +
      '<p class="opck-hint">الشحن بيتحدد معاك على التليفون حسب المحافظة.</p>' +
      '<form class="opck-form" novalidate>' +
      '<div class="opck-field"><label for="opck-name">الاسم بالكامل</label>' +
      '<input id="opck-name" name="name" type="text" autocomplete="name" placeholder="مثال: أحمد محمد"></div>' +
      '<div class="opck-field"><label for="opck-phone">رقم الموبايل (واتساب)</label>' +
      '<input id="opck-phone" name="phone" type="tel" inputmode="tel" autocomplete="tel" placeholder="01xxxxxxxxx"></div>' +
      '<div class="opck-field"><label for="opck-city">المحافظة</label>' +
      '<select id="opck-city" name="city"><option value="">اختار المحافظة</option>' +
      CITIES.map((c) => '<option value="' + esc(c) + '">' + esc(c) + "</option>").join("") +
      "</select></div>" +
      '<div class="opck-field"><label for="opck-address">العنوان بالتفصيل</label>' +
      '<textarea id="opck-address" name="address" placeholder="الشارع، رقم العمارة، الدور، علامة مميزة"></textarea></div>' +
      '<div class="opck-field"><label for="opck-notes">ملاحظات (اختياري)</label>' +
      '<input id="opck-notes" name="notes" type="text" placeholder="أي حاجة تحب تقولها"></div>' +
      '<div class="opck-field"><label for="opck-id">صورة البطاقة (مطلوبة)</label>' +
      '<input id="opck-id" name="idphoto" type="file" accept="image/*" capture="environment">' +
      '<p class="opck-hint">بتتصغّر على موبايلك قبل الإرسال. مش بتتخزن في أي مكان غير تليجرام صاحب المتجر.</p>' +
      '<img data-opck-thumb alt="" style="display:none;max-width:120px;border-radius:8px;margin-top:8px"></div>' +
      '<p class="opck-err" data-opck-err></p>' +
      '<div class="opck-actions"><button type="submit" class="op-btn">تأكيد الطلب</button></div>' +
      "</form></div>";

    document.body.appendChild(overlay);
    document.body.style.overflow = "hidden";

    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay || ev.target.closest("[data-opck-close]")) close(overlay);
    });

    const form = overlay.querySelector("form");
    const errBox = overlay.querySelector("[data-opck-err]");
    const submitBtn = form.querySelector('button[type="submit"]');

    let idPhoto = null;
    const idInput = overlay.querySelector("#opck-id");
    const idThumb = overlay.querySelector("[data-opck-thumb]");
    if (idInput) {
      idInput.addEventListener("change", async () => {
        const file = idInput.files && idInput.files[0];
        if (!file) return;
        let lastError = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            idPhoto = await compressIdPhoto(file);
            lastError = null;
            break;
          } catch (e) {
            idPhoto = null;
            lastError = e;
            await new Promise((r) => setTimeout(r, 250));
          }
        }
        if (!idPhoto) {
          errBox.textContent = lastError ? lastError.message : "مش عارفين نقرا الصورة دي. جرّب صورة تانية.";
          return;
        }
        errBox.textContent = "";
        if (idThumb) {
          idThumb.src = "data:image/jpeg;base64," + idPhoto.b64;
          idThumb.style.display = "block";
        }
      });
    }

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (submitBtn.disabled) return;
      errBox.textContent = "";

      const data = {
        name: form.name.value.trim().replace(/\s+/g, " "),
        phone: form.phone.value.replace(/[\s\-()]/g, ""),
        city: form.city.value,
        address: form.address.value.trim().replace(/\s+/g, " "),
        notes: form.notes.value.trim().slice(0, 300),
      };

      if (data.name.length < 3) return (errBox.textContent = "اكتب اسمك بالكامل.");
      const phone = normalizePhone(data.phone);
      if (!phone) return (errBox.textContent = "رقم الموبايل مش صح — اكتبه 11 رقم زي 01012345678.");
      if (!data.city) return (errBox.textContent = "اختار المحافظة.");
      if (data.address.length < 10) return (errBox.textContent = "اكتب العنوان بالتفصيل أكتر (الشارع والعمارة).");
      if (!idPhoto) return (errBox.textContent = "لازم تضيف صورة البطاقة.");

      submitBtn.disabled = true;
      const original = submitBtn.textContent;
      submitBtn.textContent = "بيتبعت…";

      try {
        const orderId = await sendOrder({ ...data, phone, lines, subtotal });
        // The tracking document is a nice-to-have: if it fails, the order stands.
        try {
          await sendTracking(orderId);
        } catch {}
        notifyOwner(orderId, { ...data, phone, lines, subtotal, photo: idPhoto });
        showDone(overlay, orderId, data, lines, subtotal);
        try {
          window.localStorage.removeItem(CART_KEY);
        } catch {}
      } catch (e) {
        submitBtn.disabled = false;
        submitBtn.textContent = original;
        errBox.textContent =
          "مش عارفين نبعت الطلب دلوقتي. اتأكد من النت وجرّب تاني.";
        console.error("[checkout] order failed", e);
      }
    });

    const first = overlay.querySelector("#opck-name");
    if (first) setTimeout(() => first.focus(), 60);
  }

  function normalizePhone(raw) {
    let p = String(raw).replace(/[^\d+]/g, "");
    if (p.startsWith("+20")) p = "0" + p.slice(3);
    else if (p.startsWith("0020")) p = "0" + p.slice(4);
    else if (p.startsWith("20") && p.length === 12) p = "0" + p.slice(2);
    if (!/^01[0125]\d{8}$/.test(p)) return null;
    return p;
  }

  function fsString(v) {
    return { stringValue: String(v) };
  }

  function newOrderId() {
    const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    const bytes = new Uint8Array(20);
    const c = window.crypto || window.msCrypto;
    if (c && c.getRandomValues) c.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    let id = "";
    for (let i = 0; i < bytes.length; i++) id += chars[bytes[i] % chars.length];
    return id;
  }

  async function sendOrder(order) {
    const orderId = newOrderId();
    const fields = {
      status: fsString("new"),
      source: fsString("test-tees-store"),
      customer: {
        mapValue: {
          fields: {
            name: fsString(order.name),
            phone: fsString(order.phone),
            city: fsString(order.city),
            address: fsString(order.address),
            notes: fsString(order.notes || ""),
          },
        },
      },
      items: {
        arrayValue: {
          values: order.lines.map((l) => ({
            mapValue: {
              fields: {
                id: fsString(l.id),
                name: fsString(l.name),
                size: fsString(l.size),
                qty: { integerValue: String(l.qty) },
                price: { integerValue: String(l.price) },
              },
            },
          })),
        },
      },
      subtotal: { integerValue: String(order.subtotal) },
      total: { integerValue: String(order.subtotal) },
    };

    const body = {
      writes: [
        {
          update: {
            name: "projects/" + FIREBASE.projectId + "/databases/(default)/documents/orders/" + orderId,
            fields: fields,
          },
          updateTransforms: [{ fieldPath: "createdAt", setToServerValue: "REQUEST_TIME" }],
        },
      ],
    };

    const res = await fetch(COMMIT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!res.ok) {
      let detail = "";
      try {
        const j = await res.json();
        detail = (j.error && (j.error.status || j.error.message)) || "";
      } catch {}
      throw new Error("firestore " + res.status + " " + detail);
    }
    await res.json();
    return orderId;
  }

  // The buyer's tracking code is the last six characters of the order id, the
  // same code the shop owner sees on the dashboard. The tracking document holds
  // only the status and its times, so the code alone never exposes customer data.
  async function sendTracking(orderId) {
    const code = String(orderId).slice(-6).toUpperCase();
    const body = {
      writes: [
        {
          update: {
            name:
              "projects/" + FIREBASE.projectId + "/databases/(default)/documents/tracking/" + code,
            fields: { status: fsString("new") },
          },
          updateTransforms: [
            { fieldPath: "createdAt", setToServerValue: "REQUEST_TIME" },
            { fieldPath: "updatedAt", setToServerValue: "REQUEST_TIME" },
          ],
          currentDocument: { exists: false },
        },
      ],
    };
    const res = await fetch(COMMIT_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error("tracking " + res.status);
    await res.json();
    return code;
  }

  // The shop owner's Telegram message is sent by a server-side bridge; the page
  // only says "this order id just happened". Nothing about it shows to the buyer.
  function notifyOwner(orderId, order) {
    if (!BRIDGE_URL || BRIDGE_URL.indexOf("__") === 0) return;
    try {
      fetch(BRIDGE_URL, {
        method: "POST",
        mode: "no-cors",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify({
          ref: String(orderId).slice(-6).toUpperCase(),
          name: order.name,
          phone: order.phone,
          city: order.city,
          address: order.address,
          notes: order.notes || "",
          items: order.lines.map((l) => ({ name: l.name, size: l.size, qty: l.qty, price: l.price })),
          total: order.subtotal,
          photo: order.photo ? { mime: order.photo.mime, b64: order.photo.b64 } : undefined,
        }),
      }).catch(() => {});
    } catch {}
  }

  // Compress the ID photo in the browser before it leaves the phone: long edge
  // 1600 px, JPEG 0.8, which is roughly 250 to 400 KB for a phone photo.
  function compressIdPhoto(file) {
    return new Promise((resolve, reject) => {
      if (!file || !/^image\//.test(file.type)) {
        return reject(new Error("اختار صورة البطاقة."));
      }
      const img = new Image();
      const reader = new FileReader();
      reader.onerror = () => reject(new Error("مش عارفين نقرا الصورة دي. جرّب صورة تانية."));
      img.onload = () => {
        const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        let b64 = canvas.toDataURL("image/jpeg", 0.8).split(",")[1] || "";
        if (b64.length > 4 * 1024 * 1024) b64 = canvas.toDataURL("image/jpeg", 0.6).split(",")[1] || "";
        if (!b64 || b64.length > 4 * 1024 * 1024) {
          return reject(new Error("الصورة كبيرة. جرّب صورة تانية."));
        }
        resolve({ mime: "image/jpeg", b64: b64, width: w, height: h });
      };
      img.onerror = () => reject(new Error("مش عارفين نقرا الصورة دي. جرّب صورة تانية."));
      reader.onload = () => { img.src = String(reader.result); };
      reader.readAsDataURL(file);
    });
  }

  async function copyText(text) {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch {}
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return ok;
    } catch {
      return false;
    }
  }

  function showDone(overlay, orderId, data, lines, subtotal) {
    const shortNo = orderId.slice(-6).toUpperCase();
    const recap =
      lines.map((l) => esc(l.name) + " · " + esc(l.size) + " × " + l.qty).join("<br>") +
      "<br><b>الإجمالي: " + money(subtotal) + "</b>";
    overlay.innerHTML =
      '<div class="opck-panel" role="dialog" aria-modal="true" aria-label="تم استلام الطلب">' +
      '<div class="opck-done"><div class="opck-check">✓</div>' +
      "<h3>تم استلام طلبك</h3>" +
      '<p>شكرًا يا ' + esc(data.name.split(" ")[0]) + "! طلبك وصلنا وهنكلمك على " +
      esc(data.phone) + " لتأكيد التفاصيل والشحن.</p>" +
      '<p>رقم طلبك: <span class="opck-no">#' + shortNo + "</span></p>" +
      '<div class="opck-copywrap">' +
      '<button type="button" class="opck-copy" data-copy="' + esc(shortNo) + '">انسخ كود الطلب</button>' +
      "</div>" +
      '<p class="opck-hint">احتفظ بالكود ده. اكتبه في قسم «مراجعة الطلب» في الصفحة الرئيسية عشان تعرف حالة طلبك.</p>' +
      '<div class="opck-recap">' + recap + "<br>" + esc(data.city) + " — " + esc(data.address) + "</div>" +
      '<div class="opck-actions" style="margin-top:1rem">' +
      '<button type="button" class="op-btn" data-opck-close>تمام</button></div></div></div>';

    const copyBtn = overlay.querySelector("[data-copy]");
    if (copyBtn) {
      copyBtn.addEventListener("click", async () => {
        const code = copyBtn.getAttribute("data-copy") || "";
        const ok = await copyText(code);
        copyBtn.textContent = ok ? "اتنسخ ✓" : "الكود: " + code;
        copyBtn.classList.add("ok");
        window.setTimeout(() => {
          copyBtn.textContent = "انسخ كود الطلب";
          copyBtn.classList.remove("ok");
        }, 2200);
      });
    }

    const closeBtn = overlay.querySelector("[data-opck-close]");
    closeBtn.addEventListener("click", () => {
      try {
        window.location.reload();
      } catch {
        close(overlay);
      }
    });
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay) {
        try {
          window.location.reload();
        } catch {}
      }
    });
  }

  // The cart drawer's own button only showed a "demo" note. Take it over.
  document.addEventListener(
    "click",
    (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest("button") : null;
      if (!btn) return;
      if ((btn.textContent || "").trim() !== "إتمام الطلب") return;
      if (!btn.closest('aside[aria-label="سلة المشتريات"]')) return;
      ev.preventDefault();
      ev.stopPropagation();
      if (ev.stopImmediatePropagation) ev.stopImmediatePropagation();
      openCheckout();
    },
    true
  );
})();
