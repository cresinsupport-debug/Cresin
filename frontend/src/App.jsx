import { useEffect, useMemo, useState } from "react";

const API = import.meta.env.VITE_API_URL || "/api";
const CATEGORIES = [
  "Varmala Preservation",
  "Name Plates",
  "Photo Frames",
  "Baby Keepsake",
  "Ring Platter",
  "Coasters & Sets",
];
const SIZES = { SMALL: 1, MEDIUM: 1.35, LARGE: 1.8, EXTRA_LARGE: 2.4 };
const ADDONS = {
  custom_name: { label: "Custom name / text", pricePaise: 19900 },
  photo: { label: "Photo inside resin", pricePaise: 29900 },
  led_light: { label: "LED light base", pricePaise: 49900 },
  extra_flowers: { label: "Extra flowers", pricePaise: 34900 },
  gift_box: { label: "Premium gift box", pricePaise: 24900 },
};
const LIFECYCLE_STEPS = [
  "PENDING_PAYMENT",
  "PAID",
  "ACCEPTED",
  "MAKING",
  "DRYING/CURING",
  "PACKED",
  "SHIPPED",
  "DELIVERED",
  "COMPLETED",
];
const ALL_ORDER_STATUSES = [
  ...LIFECYCLE_STEPS,
  "REJECTED",
  "CANCELLED",
  "REFUNDED",
];

const money = (paise) => "₹" + Math.round((paise || 0) / 100).toLocaleString("en-IN");

async function api(path, options = {}) {
  const token = localStorage.getItem("token");
  const isFormData = options.body instanceof FormData;
  const res = await fetch(`${API}${path}`, {
    ...options,
    headers: {
      ...(isFormData ? {} : { "Content-Type": "application/json" }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Something went wrong");
  return data;
}

async function uploadImageFile(file) {
  const formData = new FormData();
  formData.append("image", file);
  const data = await api("/upload", { method: "POST", body: formData });
  return data.url;
}

function quoteLocal(service, artist, size, addons, urgent) {
  const base = Math.round(service.basePricePaise * SIZES[size]);
  const addonTotal = addons.reduce((s, k) => s + ADDONS[k].pricePaise, 0);
  const urgentAmt = urgent ? Math.round((base + addonTotal) * 0.2) : 0;
  const product = base + addonTotal + urgentAmt;
  const delivery = product >= artist.freeDeliveryAbovePaise ? 0 : artist.deliveryChargePaise;
  const total = product + delivery;
  const advance = Math.round((total * artist.advancePercent) / 100);
  return { base, addonTotal, urgentAmt, product, delivery, total, advance, remaining: total - advance };
}

export default function App() {
  const [theme, setTheme] = useState(localStorage.getItem("theme") || "night");
  const [view, setView] = useState("home");
  const [artists, setArtists] = useState([]);
  const [selected, setSelected] = useState(null);
  const [user, setUser] = useState(null);
  const [myArtist, setMyArtist] = useState(null);
  const [googlePending, setGooglePending] = useState(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [search, setSearch] = useState("");
  const [city, setCity] = useState("");
  const [category, setCategory] = useState("");

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem("theme", theme);
  }, [theme]);

  async function loadArtists() {
    const params = new URLSearchParams();
    if (search) params.set("search", search);
    if (city) params.set("city", city);
    if (category) params.set("category", category);
    const data = await api(`/artists?${params}`);
    setArtists(data.artists);
  }
  useEffect(() => {
    loadArtists().catch((e) => setError(e.message));
  }, [search, city, category]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const authError = params.get("auth_error");
    const googleCode = params.get("google_code");
    if (authError) {
      setError(authError);
      setView("auth");
      window.history.replaceState({}, "", window.location.pathname);
      return;
    }
    if (googleCode) {
      window.history.replaceState({}, "", window.location.pathname);
      api("/auth/google/exchange", {
        method: "POST",
        body: JSON.stringify({ code: googleCode }),
      })
        .then((d) => {
          if (d.needsRoleSelection) {
            setGooglePending({ pendingToken: d.pendingToken, profile: d.profile });
            setView("auth");
          } else {
            localStorage.setItem("token", d.token);
            setUser(d.user);
            setMyArtist(d.artist);
            setView(d.user.role === "ARTIST" ? "dashboard" : "home");
          }
        })
        .catch((e) => {
          setError(e.message);
          setView("auth");
        });
      return;
    }
    if (!localStorage.getItem("token")) return;
    api("/auth/me")
      .then((d) => {
        setUser(d.user);
        setMyArtist(d.artist);
      })
      .catch(() => localStorage.removeItem("token"));
  }, []);

  function go(next, artist = null) {
    setError("");
    setNotice("");
    if (artist) setSelected(artist);
    setView(next);
    window.scrollTo({ top: 0 });
  }

  function logout() {
    localStorage.removeItem("token");
    setUser(null);
    setMyArtist(null);
    setGooglePending(null);
    go("home");
  }

  return (
    <div className="app">
      <header className="nav">
        <button className="brand" onClick={() => go("home")}>CRESIN</button>
        <nav className="navLinks">
          <button onClick={() => go("artists")}>Artists</button>
          <button onClick={() => { setCategory(""); go("artists"); }}>Services</button>
          <button onClick={() => go("how")}>How It Works</button>
          <button onClick={() => go(user?.role === "ARTIST" ? "dashboard" : "auth")}>Sell Your Art</button>
          {user?.role === "ADMIN" && <button onClick={() => go("admin")}>Admin</button>}
          {user && <button onClick={() => go("orders")}>My Orders</button>}
        </nav>
        <div className="navActions">
          <button className="ghost" onClick={() => setTheme(theme === "night" ? "light" : "night")}>
            {theme === "night" ? "Light" : "Night"}
          </button>
          {user
            ? <button className="goldBtn small" onClick={logout}>Logout</button>
            : <button className="goldBtn small" onClick={() => go("auth")}>Sign In</button>}
        </div>
      </header>

      {notice && <div className="notice">{notice}</div>}
      {error && <div className="errorBox">{error}</div>}

      {view === "home" && (
        <Home artists={artists} go={go} setCategory={(c) => { setCategory(c); go("artists"); }} />
      )}
      {view === "artists" && (
        <section className="section">
          <p className="eyebrow">Independent resin artists</p>
          <h1 className="pageTitle">Find your artist</h1>
          <div className="filters">
            <input placeholder="Search service, artist or city" value={search} onChange={(e) => setSearch(e.target.value)} />
            <input placeholder="City" value={city} onChange={(e) => setCity(e.target.value)} />
            <select value={category} onChange={(e) => setCategory(e.target.value)}>
              <option value="">All services</option>
              {CATEGORIES.map((c) => <option key={c}>{c}</option>)}
            </select>
          </div>
          <ArtistGrid artists={artists} go={go} />
          {!artists.length && <p className="muted">No artists match this search yet.</p>}
        </section>
      )}
      {view === "artist" && selected && (
        <ArtistPage artist={selected} go={go} setNotice={setNotice} setError={setError} user={user} />
      )}
      {view === "how" && <HowItWorks go={go} />}
      {view === "auth" && (
        <AuthPage
          googlePending={googlePending}
          clearGooglePending={() => setGooglePending(null)}
          onDone={(d) => {
            setUser(d.user);
            setMyArtist(d.artist);
            setGooglePending(null);
            go(d.user.role === "ADMIN" ? "admin" : d.user.role === "ARTIST" ? "dashboard" : "home");
          }}
          setError={setError}
        />
      )}
      {view === "admin" && user?.role === "ADMIN" && (
        <AdminPage setNotice={setNotice} setError={setError} reloadArtists={loadArtists} />
      )}
      {view === "dashboard" && user?.role === "ARTIST" && (
        <ArtistDashboard artist={myArtist} setArtist={setMyArtist} setNotice={setNotice} setError={setError} />
      )}
      {view === "orders" && user && <OrdersPage user={user} setNotice={setNotice} setError={setError} />}

      <footer className="footer">
        <div className="brand">CRESIN</div>
        <p>Created in resin, by artists. Clear pricing, secure advance, doorstep delivery.</p>
        <p className="muted">Demo profiles are labelled DEMO ARTIST and can be removed from the admin panel.</p>
      </footer>

      <nav className="bottomNav">
        <button onClick={() => go("home")}>Home</button>
        <button onClick={() => go("artists")}>Explore</button>
        <button onClick={() => go(user ? "orders" : "auth")}>Orders</button>
        <button onClick={() => go(user?.role === "ADMIN" ? "admin" : user?.role === "ARTIST" ? "dashboard" : "auth")}>
          {user?.role === "ADMIN" ? "Admin" : "Profile"}
        </button>
      </nav>
    </div>
  );
}

function Home({ artists, go, setCategory }) {
  return (
    <main>
      <section className="hero">
        <div>
          <p className="eyebrow">Premium resin art marketplace</p>
          <h1>Resin art,<br /><em>made to order.</em></h1>
          <p className="lead">Discover independent resin artists, see clear pricing, and place a custom order without endless messages.</p>
          <div className="heroActions">
            <button className="goldBtn" onClick={() => go("artists")}>Find an Artist →</button>
            <button className="ghost" onClick={() => go("how")}>How It Works</button>
          </div>
          <p className="muted">Popular: Varmala Preservation · Name Plates · Baby Keepsake</p>
        </div>
        <div className="heroArt">
          <img src="/images/hero.jpg" alt="Varmala preserved in resin" />
          <div className="heroCaption"><span>VARMALA PRESERVATION</span><em>Preserved forever, as it was.</em></div>
        </div>
      </section>

      <section className="section">
        <p className="eyebrow">Our services</p>
        <div className="serviceRow">
          {CATEGORIES.map((c) => (
            <button key={c} className="serviceCard" onClick={() => setCategory(c)}>
              <strong>{c}</strong><span>Custom made by independent artists</span>
            </button>
          ))}
        </div>
      </section>

      <section className="section">
        <div className="rowBetween">
          <div><p className="eyebrow">Featured artists</p><h2>Artists ready for your order</h2></div>
          <button className="ghost" onClick={() => go("artists")}>View all artists →</button>
        </div>
        <ArtistGrid artists={artists.slice(0, 6)} go={go} />
      </section>

      <section className="trustStrip">
        <div><strong>Instant pricing.</strong><span>Clear quotes, no hidden costs</span></div>
        <div><strong>Secure advance.</strong><span>Safe payments for every order</span></div>
        <div><strong>Doorstep delivery.</strong><span>Carefully packed and delivered to you</span></div>
      </section>
    </main>
  );
}

function ArtistGrid({ artists, go }) {
  return (
    <div className="artistGrid">
      {artists.map((a) => {
        const cheapest = a.services?.[0];
        return (
          <article className="artistCard" key={a.id}>
            <img src={a.imageUrl || "/images/artist1.jpg"} alt={a.displayName} />
            <div className="cardBody">
              <div className="rowBetween">
                <h3>{a.displayName}</h3>
                {a.isDemo && <span className="demoBadge">DEMO ARTIST</span>}
              </div>
              <p className="muted">⌖ {a.city}</p>
              <p>{cheapest?.category || "Custom resin art"}</p>
              <div className="rowBetween">
                <span className="muted">Starting at</span>
                <strong className="price">{cheapest ? money(cheapest.basePricePaise) : "—"}</strong>
              </div>
              <button className="goldBtn full" onClick={() => go("artist", a)}>View Artist</button>
            </div>
          </article>
        );
      })}
    </div>
  );
}

function HowItWorks({ go }) {
  const steps = [
    ["Choose artist", "Browse profiles, services, prices and delivery time."],
    ["Customise", "Pick size, name, photo, light and other add-ons."],
    ["Instant price", "Same pricing rules for every artist, only their prices differ."],
    ["Pay advance", "Secure Razorpay checkout. Remaining amount before dispatch."],
    ["Track delivery", "Artist accepts your order, then updates making, drying/curing, packing and shipping status."],
  ];
  return (
    <section className="section narrow">
      <p className="eyebrow">How it works</p>
      <h1 className="pageTitle">Custom orders, without the back-and-forth.</h1>
      {steps.map(([title, text], i) => (
        <div className="step" key={title}><span>{i + 1}</span><div><h3>{title}</h3><p className="muted">{text}</p></div></div>
      ))}
      <button className="goldBtn" onClick={() => go("artists")}>Find an Artist →</button>
    </section>
  );
}

function ArtistPage({ artist, go, setNotice, setError, user }) {
  const [serviceId, setServiceId] = useState(artist.services?.[0]?.id || "");
  const [size, setSize] = useState("MEDIUM");
  const [addons, setAddons] = useState([]);
  const [urgent, setUrgent] = useState(false);
  const [payPurpose, setPayPurpose] = useState("ADVANCE");
  const [busy, setBusy] = useState(false);
  const [pendingOrder, setPendingOrder] = useState(null);
  const [form, setForm] = useState({
    customerName: user?.name || "",
    customerEmail: user?.email || "",
    customerPhone: user?.phone || "",
    address: "",
    city: artist.city,
    pincode: "",
    customText: "",
    notes: "",
  });
  const service = artist.services?.find((s) => s.id === serviceId) || artist.services?.[0];
  const quote = useMemo(
    () => (service ? quoteLocal(service, artist, size, addons, urgent) : null),
    [service, artist, size, addons, urgent]
  );

  async function openRazorpayForOrder(orderObj, orderToken, purpose) {
    const payment = await api("/payments/razorpay/create-order", {
      method: "POST",
      headers: orderToken ? { "x-order-token": orderToken } : {},
      body: JSON.stringify({ orderId: orderObj.id, purpose }),
    });
    if (!window.Razorpay) throw new Error("Razorpay checkout script did not load");
    const rzp = new window.Razorpay({
      key: payment.keyId,
      amount: payment.amountPaise,
      currency: "INR",
      name: "CRESIN",
      description: `Order ${payment.orderNumber}`,
      order_id: payment.razorpayOrderId,
      prefill: { name: form.customerName, email: form.customerEmail, contact: form.customerPhone },
      theme: { color: "#C9A35C" },
      handler: async (response) => {
        try {
          await api("/payments/razorpay/verify", {
            method: "POST",
            body: JSON.stringify(response),
          });
          setPendingOrder(null);
          setNotice(`Payment successful. Order ${orderObj.orderNumber} is paid and awaiting artist acceptance.`);
          go(user ? "orders" : "home");
        } catch (err) {
          setError(err.message);
        }
      },
      modal: {
        ondismiss: () =>
          setError(`Payment cancelled. Order ${orderObj.orderNumber} remains unpaid — you can retry payment below or in My Orders.`),
      },
    });
    rzp.on("payment.failed", async (resp) => {
      const reason = resp?.error?.description || "Payment failed";
      await api("/payments/razorpay/fail", {
        method: "POST",
        headers: orderToken ? { "x-order-token": orderToken } : {},
        body: JSON.stringify({ razorpay_order_id: payment.razorpayOrderId, reason }),
      }).catch(() => {});
      setError(`Payment failed (${reason}). Order ${orderObj.orderNumber} stays unpaid — retry whenever ready.`);
    });
    rzp.open();
  }

  async function checkout(e) {
    e.preventDefault();
    setBusy(true);
    setError("");
    try {
      const created = await api("/orders", {
        method: "POST",
        body: JSON.stringify({ ...form, serviceId: service.id, size, addons, urgent }),
      });
      setPendingOrder({ order: created.order, orderToken: created.orderToken });
      await openRazorpayForOrder(created.order, created.orderToken, payPurpose);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function retryPending() {
    if (!pendingOrder) return;
    setBusy(true);
    setError("");
    try {
      await openRazorpayForOrder(pendingOrder.order, pendingOrder.orderToken, payPurpose);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  if (!service) return <section className="section"><p>This artist has no active services yet.</p></section>;

  return (
    <section className="section">
      <button className="ghost" onClick={() => go("artists")}>← All artists</button>
      <div className="artistHero">
        <img src={artist.imageUrl || "/images/artist1.jpg"} alt={artist.displayName} />
        <div>
          <p className="eyebrow">{artist.city} {artist.isDemo ? "· DEMO ARTIST" : ""}</p>
          <h1 className="pageTitle">{artist.displayName}</h1>
          <p className="lead">{artist.bio}</p>
          <p className="muted">
            Making {artist.makingDaysMin}–{artist.makingDaysMax} days · Delivery {artist.deliveryDaysMin}–{artist.deliveryDaysMax} days ·
            Advance {artist.advancePercent}%
          </p>
          {artist.instagram && <p className="muted">Instagram: {artist.instagram}</p>}
        </div>
      </div>

      {!!artist.portfolioImages?.length && (
        <div className="section" style={{ paddingInline: 0, paddingTop: 12 }}>
          <h2>Portfolio</h2>
          <div className="portfolioGrid">
            {artist.portfolioImages.map((img) => (
              <figure className="portfolioCard" key={img.id || img.url} style={{ margin: 0 }}>
                <img src={img.url} alt={img.caption || artist.displayName} />
                {img.caption && <div><small className="muted">{img.caption}</small></div>}
              </figure>
            ))}
          </div>
        </div>
      )}

      <div className="twoCol">
        <div>
          <h2>Services</h2>
          {artist.services.map((s) => (
            <button key={s.id} className={`listCard ${s.id === service.id ? "selected" : ""}`} onClick={() => setServiceId(s.id)}>
              <span><strong>{s.name}</strong><small>{s.description}</small></span>
              <strong>{money(s.basePricePaise)}</strong>
            </button>
          ))}
          {!!artist.products?.length && <h2>Products</h2>}
          {artist.products?.map((p) => (
            <div className="listCard" key={p.id}>
              <span><strong>{p.name}</strong><small>{p.description}</small></span><strong>{money(p.pricePaise)}</strong>
            </div>
          ))}
        </div>

        <form className="panel" onSubmit={checkout}>
          <h2>Custom order</h2>
          <label>Size
            <select value={size} onChange={(e) => setSize(e.target.value)}>
              {Object.keys(SIZES).map((s) => <option key={s} value={s}>{s.replace("_", " ")}</option>)}
            </select>
          </label>
          <div className="checkGrid">
            {Object.entries(ADDONS).map(([key, addon]) => (
              <label className="check" key={key}>
                <input
                  type="checkbox"
                  checked={addons.includes(key)}
                  onChange={(e) => setAddons(e.target.checked ? [...addons, key] : addons.filter((a) => a !== key))}
                />
                {addon.label} · {money(addon.pricePaise)}
              </label>
            ))}
            <label className="check">
              <input type="checkbox" checked={urgent} onChange={(e) => setUrgent(e.target.checked)} />
              Urgent order · +20%
            </label>
          </div>
          <div className="breakdown">
            <span>Base <b>{money(quote.base)}</b></span>
            <span>Add-ons <b>{money(quote.addonTotal)}</b></span>
            <span>Urgent <b>{money(quote.urgentAmt)}</b></span>
            <span>Delivery <b>{quote.delivery ? money(quote.delivery) : "Free"}</b></span>
            <span className="total">Total <b>{money(quote.total)}</b></span>
            <span>Advance ({artist.advancePercent}%) <b>{money(quote.advance)}</b></span>
            <span>Remaining <b>{money(quote.remaining)}</b></span>
          </div>
          {["customerName", "customerEmail", "customerPhone", "address", "city", "pincode", "customText", "notes"].map((field) => (
            <label key={field}>{field.replace(/([A-Z])/g, " $1")}
              <input
                required={!["customText", "notes"].includes(field)}
                value={form[field]}
                onChange={(e) => setForm({ ...form, [field]: e.target.value })}
              />
            </label>
          ))}
          <label>Pay now
            <select value={payPurpose} onChange={(e) => setPayPurpose(e.target.value)}>
              <option value="ADVANCE">Advance only · {money(quote.advance)}</option>
              <option value="FULL">Full amount · {money(quote.total)}</option>
            </select>
          </label>
          <button className="goldBtn full" disabled={busy}>{busy ? "Opening secure checkout…" : "Pay with Razorpay"}</button>
          {pendingOrder && (
            <button type="button" className="ghost full" disabled={busy} onClick={retryPending}>
              Retry Payment for {pendingOrder.order.orderNumber}
            </button>
          )}
          <p className="muted small">Real Razorpay checkout. No extra platform fee is added to your checkout total.</p>
        </form>
      </div>
    </section>
  );
}

function AuthPage({ onDone, setError, googlePending, clearGooglePending }) {
  const [mode, setMode] = useState("login");
  const [providers, setProviders] = useState({ googleEnabled: false });
  const [roleChoice, setRoleChoice] = useState("CUSTOMER");
  const [googleDetails, setGoogleDetails] = useState({ displayName: "", city: "", phone: "" });
  const [form, setForm] = useState({ name: "", email: "", phone: "", password: "", role: "CUSTOMER", city: "" });

  useEffect(() => {
    api("/auth/providers").then(setProviders).catch(() => {});
  }, []);

  async function submit(e) {
    e.preventDefault();
    setError("");
    try {
      const data = await api(mode === "login" ? "/auth/login" : "/auth/register", {
        method: "POST",
        body: JSON.stringify(form),
      });
      localStorage.setItem("token", data.token);
      onDone(data);
    } catch (err) {
      setError(err.message);
    }
  }

  async function completeGoogleRole(e) {
    e.preventDefault();
    setError("");
    try {
      const data = await api("/auth/google/complete-role", {
        method: "POST",
        body: JSON.stringify({
          pendingToken: googlePending.pendingToken,
          role: roleChoice,
          displayName: googleDetails.displayName || googlePending.profile?.name,
          city: googleDetails.city,
          phone: googleDetails.phone,
        }),
      });
      localStorage.setItem("token", data.token);
      onDone(data);
    } catch (err) {
      setError(err.message);
    }
  }

  if (googlePending) {
    return (
      <section className="section narrow">
        <p className="eyebrow">First-time Google sign-in</p>
        <h1 className="pageTitle">Choose how you will use CRESIN</h1>
        <form className="panel" onSubmit={completeGoogleRole}>
          <p className="muted">
            Signed in as <strong>{googlePending.profile?.name}</strong> ({googlePending.profile?.email})
          </p>
          <div className="roleGrid">
            <button
              type="button"
              className={`roleCard ${roleChoice === "CUSTOMER" ? "selected" : ""}`}
              onClick={() => setRoleChoice("CUSTOMER")}
            >
              <strong>Customer</strong>
              <span className="muted small">Browse verified resin artists, customize orders, and track delivery.</span>
            </button>
            <button
              type="button"
              className={`roleCard ${roleChoice === "ARTIST" ? "selected" : ""}`}
              onClick={() => setRoleChoice("ARTIST")}
            >
              <strong>Resin Artist (Free)</strong>
              <span className="muted small">Free onboarding, zero listing fee. 5.5% commission on completed orders only.</span>
            </button>
          </div>
          <label>Phone (optional)
            <input value={googleDetails.phone} onChange={(e) => setGoogleDetails({ ...googleDetails, phone: e.target.value })} />
          </label>
          {roleChoice === "ARTIST" && (
            <>
              <label>Studio / Artist Name
                <input
                  placeholder={googlePending.profile?.name || "Your studio name"}
                  value={googleDetails.displayName}
                  onChange={(e) => setGoogleDetails({ ...googleDetails, displayName: e.target.value })}
                />
              </label>
              <label>City
                <input
                  required
                  placeholder="e.g. Pune"
                  value={googleDetails.city}
                  onChange={(e) => setGoogleDetails({ ...googleDetails, city: e.target.value })}
                />
              </label>
            </>
          )}
          <button className="goldBtn full">
            {roleChoice === "ARTIST" ? "Continue to Free Artist Onboarding" : "Continue as Customer"}
          </button>
          <button type="button" className="ghost full" onClick={clearGooglePending}>Cancel</button>
        </form>
      </section>
    );
  }

  return (
    <section className="section narrow">
      <p className="eyebrow">Welcome</p>
      <h1 className="pageTitle">{mode === "login" ? "Sign in" : "Create account"}</h1>
      <div className="panel">
        <button
          type="button"
          className="ghost full"
          onClick={() => {
            if (!providers.googleEnabled) {
              setError("Google login is not configured yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in backend/.env.");
              return;
            }
            window.location.href = `${API}/auth/google`;
          }}
        >
          Continue with Google (Customers &amp; Artists)
        </button>
        <p className="muted small" style={{ margin: 0 }}>
          {providers.googleEnabled
            ? "First-time Google users choose Customer or Artist. Admin login uses email and password below."
            : "Google Sign-In requires GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in backend/.env."}
        </p>
        <div className="divider">or use email &amp; password</div>
        <form onSubmit={submit} style={{ display: "grid", gap: 16 }}>
          {mode === "register" && (
            <>
              <label>Name<input required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></label>
              <label>Phone<input value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></label>
              <label>I am a
                <select value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value })}>
                  <option value="CUSTOMER">Customer</option>
                  <option value="ARTIST">Resin artist (Free onboarding)</option>
                </select>
              </label>
              {form.role === "ARTIST" && (
                <label>City<input required value={form.city} onChange={(e) => setForm({ ...form, city: e.target.value })} /></label>
              )}
            </>
          )}
          <label>Email<input required type="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></label>
          <label>Password<input required minLength={8} type="password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></label>
          <button className="goldBtn full">{mode === "login" ? "Sign In" : "Create Account"}</button>
          <button type="button" className="ghost full" onClick={() => setMode(mode === "login" ? "register" : "login")}>
            {mode === "login" ? "New here? Create account" : "Already have an account? Sign in"}
          </button>
        </form>
      </div>
    </section>
  );
}

function OrderTimeline({ status }) {
  if (["REJECTED", "CANCELLED", "REFUNDED"].includes(status)) {
    return <div className="timeline"><span className="timelineStep active">{status}</span></div>;
  }
  const activeIdx = LIFECYCLE_STEPS.indexOf(status);
  return (
    <div className="timeline">
      {LIFECYCLE_STEPS.map((step, idx) => (
        <span key={step} className={`timelineStep ${idx <= activeIdx ? "active" : ""}`}>
          {step.replace("_", " ")}
        </span>
      ))}
    </div>
  );
}

function OrdersPage({ user, setNotice, setError }) {
  const [orders, setOrders] = useState([]);

  async function load() {
    const d = await api("/orders/mine");
    setOrders(d.orders);
  }

  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, []);

  async function payOrder(order, purpose) {
    try {
      const payment = await api("/payments/razorpay/create-order", {
        method: "POST",
        body: JSON.stringify({ orderId: order.id, purpose }),
      });
      if (!window.Razorpay) throw new Error("Razorpay checkout script did not load");
      const rzp = new window.Razorpay({
        key: payment.keyId,
        amount: payment.amountPaise,
        currency: "INR",
        name: "CRESIN",
        description: `Order ${order.orderNumber} (${purpose})`,
        order_id: payment.razorpayOrderId,
        theme: { color: "#C9A35C" },
        handler: async (response) => {
          try {
            await api("/payments/razorpay/verify", { method: "POST", body: JSON.stringify(response) });
            setNotice(`${purpose === "REMAINING" ? "Remaining" : "Order"} payment successful.`);
            await load();
          } catch (err) {
            setError(err.message);
          }
        },
        modal: {
          ondismiss: () => setError("Checkout closed before payment completed. Order remains saved for retry."),
        },
      });
      rzp.on("payment.failed", async (resp) => {
        const reason = resp?.error?.description || "Payment failed";
        await api("/payments/razorpay/fail", {
          method: "POST",
          body: JSON.stringify({ razorpay_order_id: payment.razorpayOrderId, reason }),
        }).catch(() => {});
        setError(`Payment failed (${reason}). You can retry below.`);
        await load();
      });
      rzp.open();
    } catch (e) {
      setError(e.message);
    }
  }

  async function cancelOrder(order) {
    try {
      await api(`/orders/${order.id}/cancel`, { method: "POST", body: JSON.stringify({ reason: "Cancelled by customer" }) });
      setNotice(`Order ${order.orderNumber} cancelled.`);
      await load();
    } catch (e) {
      setError(e.message);
    }
  }

  async function confirmCompletion(order) {
    try {
      await api(`/orders/${order.id}/confirm-completion`, { method: "POST" });
      setNotice(`Order ${order.orderNumber} marked COMPLETED.`);
      await load();
    } catch (e) {
      setError(e.message);
    }
  }

  return (
    <section className="section">
      <p className="eyebrow">{user.role}</p>
      <h1 className="pageTitle">My Orders</h1>
      {!orders.length && <p className="muted">No orders yet.</p>}
      {orders.map((o) => {
        const isTerminal = ["REJECTED", "CANCELLED", "REFUNDED", "COMPLETED"].includes(o.status);
        const lastFailed = [...(o.payments || [])].reverse().find((p) => p.status === "FAILED");
        return (
          <article className="panel orderCard" key={o.id}>
            <div className="rowBetween">
              <strong>{o.orderNumber}</strong>
              <span className="demoBadge">{o.status}</span>
            </div>
            <OrderTimeline status={o.status} />
            <p>{o.service?.name} · {o.artist?.displayName} · {o.size}</p>
            <p className="muted">
              Product {money(o.productAmountPaise)} + Delivery {o.deliveryPaise ? money(o.deliveryPaise) : "Free"} =
              Total <strong>{money(o.totalPaise)}</strong> · Paid {money(o.amountPaidPaise)} · Remaining {money(o.remainingPaise)}
            </p>
            {o.refundedPaise > 0 && <p className="muted">Refunded: {money(o.refundedPaise)}</p>}
            {o.rejectedReason && <p className="muted">Artist note: {o.rejectedReason}</p>}
            {lastFailed && o.status === "PENDING_PAYMENT" && (
              <p className="muted small">Last payment attempt failed: {lastFailed.failureReason}</p>
            )}
            {user.role === "CUSTOMER" && !isTerminal && (
              <div className="actions">
                {o.status === "PENDING_PAYMENT" && (
                  <>
                    <button className="goldBtn small" onClick={() => payOrder(o, "ADVANCE")}>
                      {lastFailed ? "Retry Advance" : "Pay Advance"} {money(o.advanceDuePaise)}
                    </button>
                    <button className="ghost" onClick={() => payOrder(o, "FULL")}>
                      Pay Full {money(o.totalPaise)}
                    </button>
                  </>
                )}
                {o.status !== "PENDING_PAYMENT" && o.remainingPaise > 0 && (
                  <button className="goldBtn small" onClick={() => payOrder(o, "REMAINING")}>
                    Pay Remaining {money(o.remainingPaise)}
                  </button>
                )}
                {o.status === "DELIVERED" && o.remainingPaise === 0 && (
                  <button className="goldBtn small" onClick={() => confirmCompletion(o)}>
                    Confirm Delivery &amp; Complete
                  </button>
                )}
                {["PENDING_PAYMENT", "PAID", "ACCEPTED", "MAKING", "DRYING/CURING"].includes(o.status) && (
                  <button className="danger" onClick={() => cancelOrder(o)}>Cancel Order</button>
                )}
              </div>
            )}
          </article>
        );
      })}
    </section>
  );
}

function AdminPage({ setNotice, setError, reloadArtists }) {
  const [stats, setStats] = useState(null);
  const [artists, setArtists] = useState([]);
  const [orders, setOrders] = useState([]);
  const [payouts, setPayouts] = useState([]);
  const [form, setForm] = useState({
    displayName: "",
    city: "",
    email: "",
    phone: "",
    bio: "",
    imageUrl: "",
    serviceName: "",
    category: "Varmala Preservation",
    basePriceRupees: "",
    advancePercent: 50,
    isDemo: false,
  });

  async function load() {
    const [s, a, o, p] = await Promise.all([
      api("/admin/stats"),
      api("/admin/artists"),
      api("/admin/orders"),
      api("/admin/payouts"),
    ]);
    setStats(s);
    setArtists(a.artists);
    setOrders(o.orders);
    setPayouts(p.payouts);
  }
  useEffect(() => {
    load().catch((e) => setError(e.message));
  }, []);

  async function act(fn, message) {
    try {
      await fn();
      setNotice(message);
      await load();
      await reloadArtists();
    } catch (e) {
      setError(e.message);
    }
  }

  return (
    <section className="section">
      <p className="eyebrow">Owner only</p>
      <h1 className="pageTitle">Admin Panel</h1>
      {stats && (
        <div className="statsGrid">
          <div><strong>{stats.artists}</strong><span>Artists ({stats.pendingArtists} pending)</span></div>
          <div><strong>{stats.orders}</strong><span>Total orders</span></div>
          <div><strong>{money(stats.collectedPaise)}</strong><span>Client payments collected</span></div>
          <div><strong>{money(stats.earnedCommissionPaise)}</strong><span>Commission earned (Completed)</span></div>
          <div><strong>{money(stats.reservedCommissionPaise)}</strong><span>Pending / reserved commission</span></div>
          <div><strong>{money(stats.pendingPayoutsPaise)}</strong><span>Pending payouts ({money(stats.releasablePayoutsPaise)} releasable)</span></div>
          <div><strong>{money(stats.completedPayoutsPaise)}</strong><span>Completed payouts</span></div>
        </div>
      )}

      <h2>Artist profiles &amp; onboarding approvals</h2>
      <div className="tableWrap">
        <table>
          <thead>
            <tr>
              <th>Artist</th>
              <th>City</th>
              <th>Onboarding</th>
              <th>Payout (masked)</th>
              <th>Orders</th>
              <th>Status</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {artists.map((a) => (
              <tr key={a.id}>
                <td>
                  <strong>{a.displayName}</strong> {a.isDemo && <span className="demoBadge">DEMO</span>}
                  <div className="muted small">{a.user?.email}</div>
                </td>
                <td>{a.city}</td>
                <td>{a.onboarding ? `${a.onboarding.completedCount}/${a.onboarding.totalCount}` : "—"}</td>
                <td className="small">
                  {a.payoutSummary?.hasPayoutDetails
                    ? `${a.payoutSummary.accountHolderName} · ${a.payoutSummary.accountNumberMasked || a.payoutSummary.upiIdMasked}`
                    : "Not set"}
                </td>
                <td>{a._count?.orders || 0}</td>
                <td>
                  <strong>{a.approvalStatus}</strong> · {a.isVisible ? "Visible" : "Hidden"}
                </td>
                <td className="actions">
                  <button
                    onClick={() =>
                      act(
                        () =>
                          api(`/admin/artists/${a.id}`, {
                            method: "PATCH",
                            body: JSON.stringify({ approvalStatus: "APPROVED", isVisible: true, moderationNote: "" }),
                          }),
                        "Artist approved and visible."
                      )
                    }
                  >
                    Approve
                  </button>
                  <button
                    onClick={() => {
                      const note = prompt("Reason for rejection (shown to artist):", a.moderationNote || "") ?? "";
                      act(
                        () =>
                          api(`/admin/artists/${a.id}`, {
                            method: "PATCH",
                            body: JSON.stringify({ approvalStatus: "REJECTED", moderationNote: note }),
                          }),
                        "Artist rejected and hidden."
                      );
                    }}
                  >
                    Reject
                  </button>
                  <button
                    onClick={() =>
                      act(
                        () =>
                          api(`/admin/artists/${a.id}`, {
                            method: "PATCH",
                            body: JSON.stringify({ isVisible: !a.isVisible }),
                          }),
                        a.isVisible ? "Artist hidden." : "Artist visible."
                      )
                    }
                  >
                    {a.isVisible ? "Hide" : "Show"}
                  </button>
                  <button
                    onClick={() => {
                      const note = prompt("Suspension note (optional):", a.moderationNote || "") ?? "";
                      act(
                        () =>
                          api(`/admin/artists/${a.id}`, {
                            method: "PATCH",
                            body: JSON.stringify({ approvalStatus: "SUSPENDED", moderationNote: note }),
                          }),
                        "Artist suspended."
                      );
                    }}
                  >
                    Suspend
                  </button>
                  <button
                    className="danger"
                    onClick={() => {
                      if (confirm(`Remove ${a.displayName}?`)) {
                        act(() => api(`/admin/artists/${a.id}`, { method: "DELETE" }), "Artist removed.");
                      }
                    }}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="twoCol">
        <form
          className="panel"
          onSubmit={(e) => {
            e.preventDefault();
            act(() => api("/admin/artists", { method: "POST", body: JSON.stringify(form) }), "Artist added.");
          }}
        >
          <h2>Add artist</h2>
          {["displayName", "city", "email", "phone", "bio", "imageUrl", "serviceName", "basePriceRupees"].map((f) => (
            <label key={f}>{f.replace(/([A-Z])/g, " $1")}
              <input value={form[f]} onChange={(e) => setForm({ ...form, [f]: e.target.value })} />
            </label>
          ))}
          <label>Category
            <select value={form.category} onChange={(e) => setForm({ ...form, category: e.target.value })}>
              {CATEGORIES.map((c) => <option key={c}>{c}</option>)}
            </select>
          </label>
          <label className="check">
            <input type="checkbox" checked={form.isDemo} onChange={(e) => setForm({ ...form, isDemo: e.target.checked })} /> Demo artist
          </label>
          <button className="goldBtn full">Add Artist</button>
        </form>

        <div>
          <h2>Orders</h2>
          {orders.map((o) => (
            <article className="panel orderCard" key={o.id}>
              <div className="rowBetween"><strong>{o.orderNumber}</strong><span className="demoBadge">{o.status}</span></div>
              <p>{o.customerName} · {o.artist?.displayName} · {money(o.totalPaise)}</p>
              <p className="muted">
                Paid {money(o.amountPaidPaise)} · Refunded {money(o.refundedPaise)} · Commission {money(o.platformFeePaise)} · Artist {money(o.artistAmountPaise)}
              </p>
              <div className="actions">
                <select
                  value={o.status}
                  onChange={(e) =>
                    act(
                      () => api(`/orders/${o.id}/status`, { method: "PATCH", body: JSON.stringify({ status: e.target.value }) }),
                      "Order status updated."
                    )
                  }
                >
                  {ALL_ORDER_STATUSES.map((s) => <option key={s}>{s}</option>)}
                </select>
                {o.amountPaidPaise > o.refundedPaise && o.status !== "REFUNDED" && (
                  <button
                    className="danger"
                    onClick={() => {
                      const amt = prompt("Refund amount in ₹ (leave blank for full remaining refund):", "");
                      if (amt === null) return;
                      act(
                        () =>
                          api(`/admin/orders/${o.id}/refund`, {
                            method: "POST",
                            body: JSON.stringify(amt.trim() ? { amountRupees: Number(amt) } : {}),
                          }),
                        "Refund recorded and ledger reversed proportionally."
                      );
                    }}
                  >
                    Refund
                  </button>
                )}
              </div>
            </article>
          ))}

          <h2>Artist payouts ledger</h2>
          {payouts.map((p) => (
            <article className="panel orderCard" key={p.id}>
              <div className="rowBetween">
                <strong>{p.artist?.displayName}</strong>
                <span className="demoBadge">{p.status}</span>
              </div>
              <p>
                Payout {money(p.amountPaise)} · Commission {money(p.platformFeePaise)} · Order {p.order?.orderNumber} ({p.order?.status})
              </p>
              {p.artist?.payoutSummary?.hasPayoutDetails && (
                <p className="muted small">
                  To: {p.artist.payoutSummary.accountHolderName} ·{" "}
                  {p.artist.payoutSummary.accountNumberMasked || p.artist.payoutSummary.upiIdMasked}
                </p>
              )}
              <p className="muted small">{p.note}</p>
              {(p.status === "RELEASABLE" || p.status === "DUE") && p.order?.status === "COMPLETED" && (
                <button
                  className="goldBtn small"
                  onClick={() =>
                    act(
                      () => api(`/admin/payouts/${p.id}`, { method: "PATCH", body: JSON.stringify({ status: "PAID_MANUALLY" }) }),
                      "Payout marked paid manually."
                    )
                  }
                >
                  Mark Paid Manually
                </button>
              )}
            </article>
          ))}
        </div>
      </div>
    </section>
  );
}

function ArtistDashboard({ artist, setArtist, setNotice, setError }) {
  const [profile, setProfile] = useState({});
  const [service, setService] = useState({ name: "", category: CATEGORIES[0], description: "", basePriceRupees: "", imageUrl: "" });
  const [product, setProduct] = useState({ name: "", category: CATEGORIES[0], description: "", priceRupees: "", imageUrl: "" });
  const [payoutForm, setPayoutForm] = useState({
    accountHolderName: "",
    accountNumber: "",
    ifsc: "",
    upiId: "",
    razorpayAccountId: "",
  });
  const [termsChecked, setTermsChecked] = useState(false);
  const [portfolioCaption, setPortfolioCaption] = useState("");
  const [orders, setOrders] = useState([]);

  useEffect(() => {
    if (!artist) return;
    setProfile({
      displayName: artist.displayName || "",
      city: artist.city || "",
      bio: artist.bio || "",
      imageUrl: artist.imageUrl || "",
      instagram: artist.instagram || "",
      advancePercent: artist.advancePercent ?? 50,
      deliveryChargeRupees: Math.round((artist.deliveryChargePaise ?? 14900) / 100),
      freeDeliveryAboveRupees: Math.round((artist.freeDeliveryAbovePaise ?? 299900) / 100),
      makingDaysMin: artist.makingDaysMin ?? 5,
      makingDaysMax: artist.makingDaysMax ?? 10,
      deliveryDaysMin: artist.deliveryDaysMin ?? 3,
      deliveryDaysMax: artist.deliveryDaysMax ?? 7,
    });
    setPayoutForm((prev) => ({
      ...prev,
      accountHolderName: artist.payoutSummary?.accountHolderName || "",
    }));
    setTermsChecked(Boolean(artist.commissionTermsAccepted));
  }, [artist]);

  async function loadOrders() {
    const d = await api("/orders/mine");
    setOrders(d.orders);
  }

  useEffect(() => {
    loadOrders().catch((e) => setError(e.message));
  }, []);

  async function run(fn, message) {
    setError("");
    try {
      await fn();
      if (message) setNotice(message);
    } catch (e) {
      setError(e.message);
    }
  }

  if (!artist) return <section className="section"><p>Artist profile is being prepared.</p></section>;

  const checklist = artist.onboarding;
  const pct = checklist ? Math.round((checklist.completedCount / checklist.totalCount) * 100) : 0;

  return (
    <section className="section">
      <p className="eyebrow">Free artist onboarding &amp; studio dashboard</p>
      <div className="rowBetween">
        <h1 className="pageTitle">{artist.displayName}</h1>
        <span className="demoBadge">{artist.approvalStatus}</span>
      </div>
      <p className="muted">
        Zero listing fee, zero subscription.{" "}
        {artist.approvalStatus === "APPROVED" && artist.isVisible
          ? "Your profile is live in the public marketplace."
          : artist.approvalStatus === "REJECTED" || artist.approvalStatus === "SUSPENDED"
          ? `Profile is hidden (${artist.approvalStatus})${artist.moderationNote ? `: ${artist.moderationNote}` : "."}`
          : "Your profile stays PENDING and hidden from public pages until admin approves it."}
      </p>

      {checklist && (
        <div className="panel">
          <div className="rowBetween">
            <h2 style={{ margin: 0 }}>Onboarding progress ({checklist.completedCount}/{checklist.totalCount})</h2>
            <span className="muted">{pct}% complete</span>
          </div>
          <div className="progressBar"><div className="progressFill" style={{ width: `${pct}%` }} /></div>
          <div className="checklist">
            {checklist.steps.map((s) => (
              <div className={`checkItem ${s.done ? "done" : ""}`} key={s.key}>
                <span>{s.done ? "✓" : "○"} {s.label}</span>
                <span className="small muted">{s.done ? "Done" : "Pending"}</span>
              </div>
            ))}
          </div>
          {checklist.isReadyForReview && artist.approvalStatus !== "APPROVED" && (
            <button
              className="goldBtn"
              onClick={() =>
                run(async () => {
                  const d = await api("/artist/submit-onboarding", { method: "POST" });
                  setArtist(d.artist);
                }, "Onboarding submitted for admin approval.")
              }
            >
              {checklist.submittedAt ? "Submitted — Awaiting Admin Approval" : "Submit Profile for Admin Approval"}
            </button>
          )}
        </div>
      )}

      <div className="twoCol">
        <div>
          <form
            className="panel"
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                const d = await api("/artist/profile", { method: "PATCH", body: JSON.stringify(profile) });
                setArtist(d.artist);
              }, "Profile and pricing rules saved.");
            }}
          >
            <h2>1. Studio profile &amp; delivery rules</h2>
            <label>Display Name
              <input required value={profile.displayName || ""} onChange={(e) => setProfile({ ...profile, displayName: e.target.value })} />
            </label>
            <label>City
              <input required value={profile.city || ""} onChange={(e) => setProfile({ ...profile, city: e.target.value })} />
            </label>
            <label>Bio (min 10 characters)
              <textarea rows={3} value={profile.bio || ""} onChange={(e) => setProfile({ ...profile, bio: e.target.value })} />
            </label>
            <label>Profile Photo URL or Upload
              <input value={profile.imageUrl || ""} onChange={(e) => setProfile({ ...profile, imageUrl: e.target.value })} />
              <div className="uploadRow">
                <input
                  className="fileInput"
                  type="file"
                  accept="image/*"
                  onChange={(e) => {
                    const file = e.target.files?.[0];
                    if (!file) return;
                    run(async () => {
                      const url = await uploadImageFile(file);
                      setProfile((p) => ({ ...p, imageUrl: url }));
                    }, "Profile photo uploaded — click Save Profile to apply.");
                  }}
                />
              </div>
            </label>
            <label>Instagram handle / link
              <input value={profile.instagram || ""} onChange={(e) => setProfile({ ...profile, instagram: e.target.value })} />
            </label>
            <div className="inlineRow">
              <label>Advance % (0–100)
                <input type="number" min="0" max="100" value={profile.advancePercent ?? 50}
                  onChange={(e) => setProfile({ ...profile, advancePercent: Number(e.target.value) })} />
              </label>
              <label>Delivery Charge (₹)
                <input type="number" min="0" value={profile.deliveryChargeRupees ?? 149}
                  onChange={(e) => setProfile({ ...profile, deliveryChargeRupees: Number(e.target.value) })} />
              </label>
            </div>
            <label>Free Delivery Above (₹)
              <input type="number" min="0" value={profile.freeDeliveryAboveRupees ?? 2999}
                onChange={(e) => setProfile({ ...profile, freeDeliveryAboveRupees: Number(e.target.value) })} />
            </label>
            <div className="inlineRow">
              <label>Making Days Min
                <input type="number" min="1" value={profile.makingDaysMin ?? 5}
                  onChange={(e) => setProfile({ ...profile, makingDaysMin: Number(e.target.value) })} />
              </label>
              <label>Making Days Max
                <input type="number" min="1" value={profile.makingDaysMax ?? 10}
                  onChange={(e) => setProfile({ ...profile, makingDaysMax: Number(e.target.value) })} />
              </label>
            </div>
            <div className="inlineRow">
              <label>Delivery Days Min
                <input type="number" min="1" value={profile.deliveryDaysMin ?? 3}
                  onChange={(e) => setProfile({ ...profile, deliveryDaysMin: Number(e.target.value) })} />
              </label>
              <label>Delivery Days Max
                <input type="number" min="1" value={profile.deliveryDaysMax ?? 7}
                  onChange={(e) => setProfile({ ...profile, deliveryDaysMax: Number(e.target.value) })} />
              </label>
            </div>
            <button className="goldBtn full">Save Profile &amp; Rules</button>
          </form>

          <div className="panel">
            <h2>3. Portfolio images</h2>
            <p className="muted small">Upload photos of your resin work. These appear on your studio page.</p>
            <label>Caption (optional)
              <input placeholder="e.g. Varmala clock with gold flakes" value={portfolioCaption}
                onChange={(e) => setPortfolioCaption(e.target.value)} />
            </label>
            <input
              className="fileInput"
              type="file"
              accept="image/*"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (!file) return;
                run(async () => {
                  const url = await uploadImageFile(file);
                  const d = await api("/artist/portfolio", {
                    method: "POST",
                    body: JSON.stringify({ url, caption: portfolioCaption }),
                  });
                  setArtist(d.artist);
                  setPortfolioCaption("");
                }, "Portfolio image added.");
              }}
            />
            {!!artist.portfolioImages?.length && (
              <div className="portfolioGrid">
                {artist.portfolioImages.map((img) => (
                  <div className="portfolioCard" key={img.id}>
                    <img src={img.url} alt={img.caption || "Portfolio"} />
                    <div>
                      <small className="muted">{img.caption || "Work"}</small>
                      <button
                        type="button"
                        className="ghost"
                        style={{ padding: "4px 8px", fontSize: 12 }}
                        onClick={() =>
                          run(async () => {
                            const d = await api(`/artist/portfolio/${img.id}`, { method: "DELETE" });
                            setArtist(d.artist);
                          }, "Image removed.")
                        }
                      >
                        Remove
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div>
          <form
            className="panel"
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                const d = await api("/artist/services", { method: "POST", body: JSON.stringify(service) });
                if (d.artist) setArtist(d.artist);
                setService({ name: "", category: CATEGORIES[0], description: "", basePriceRupees: "", imageUrl: "" });
              }, "Service added.");
            }}
          >
            <h2>2. Services &amp; products</h2>
            <label>Service Name
              <input required value={service.name} onChange={(e) => setService({ ...service, name: e.target.value })} />
            </label>
            <label>Description
              <input value={service.description} onChange={(e) => setService({ ...service, description: e.target.value })} />
            </label>
            <label>Base Price (₹)
              <input required type="number" min="1" value={service.basePriceRupees}
                onChange={(e) => setService({ ...service, basePriceRupees: e.target.value })} />
            </label>
            <label>Category
              <select value={service.category} onChange={(e) => setService({ ...service, category: e.target.value })}>
                {CATEGORIES.map((c) => <option key={c}>{c}</option>)}
              </select>
            </label>
            <button className="goldBtn full">Add Service</button>
            {!!artist.services?.length && (
              <div style={{ display: "grid", gap: 8, marginTop: 8 }}>
                {artist.services.map((s) => (
                  <div className="checkItem" key={s.id}>
                    <span><strong>{s.name}</strong> · {money(s.basePricePaise)}</span>
                    <button
                      type="button"
                      className="ghost"
                      onClick={() =>
                        run(async () => {
                          const d = await api(`/artist/services/${s.id}`, { method: "DELETE" });
                          if (d.artist) setArtist(d.artist);
                        }, "Service removed.")
                      }
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
            )}
          </form>

          <form
            className="panel"
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                const d = await api("/artist/products", { method: "POST", body: JSON.stringify(product) });
                if (d.artist) setArtist(d.artist);
                setProduct({ name: "", category: CATEGORIES[0], description: "", priceRupees: "", imageUrl: "" });
              }, "Product added.");
            }}
          >
            <h2>Ready / catalog products</h2>
            {["name", "description", "priceRupees", "imageUrl"].map((f) => (
              <label key={f}>{f.replace(/([A-Z])/g, " $1")}
                <input
                  required={f === "name" || f === "priceRupees"}
                  type={f === "priceRupees" ? "number" : "text"}
                  value={product[f]}
                  onChange={(e) => setProduct({ ...product, [f]: e.target.value })}
                />
              </label>
            ))}
            <label>Category
              <select value={product.category} onChange={(e) => setProduct({ ...product, category: e.target.value })}>
                {CATEGORIES.map((c) => <option key={c}>{c}</option>)}
              </select>
            </label>
            <button className="goldBtn full">Add Product</button>
          </form>

          <form
            className="panel"
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                const d = await api("/artist/payout-details", { method: "PATCH", body: JSON.stringify(payoutForm) });
                setArtist(d.artist);
                setPayoutForm((p) => ({ ...p, accountNumber: "", ifsc: "", upiId: "", razorpayAccountId: "" }));
              }, "Payout details saved and masked.");
            }}
          >
            <h2>4. Payout details (masked)</h2>
            {artist.payoutSummary?.hasPayoutDetails && (
              <div className="breakdown" style={{ paddingBlock: 10 }}>
                <span>Holder <b>{artist.payoutSummary.accountHolderName}</b></span>
                {artist.payoutSummary.accountNumberMasked && (
                  <span>Account <b>{artist.payoutSummary.accountNumberMasked}</b></span>
                )}
                {artist.payoutSummary.ifscMasked && <span>IFSC <b>{artist.payoutSummary.ifscMasked}</b></span>}
                {artist.payoutSummary.upiIdMasked && <span>UPI <b>{artist.payoutSummary.upiIdMasked}</b></span>}
                {artist.payoutSummary.razorpayAccountIdMasked && (
                  <span>Razorpay Linked ID <b>{artist.payoutSummary.razorpayAccountIdMasked}</b></span>
                )}
              </div>
            )}
            <label>Account Holder Name
              <input required value={payoutForm.accountHolderName}
                onChange={(e) => setPayoutForm({ ...payoutForm, accountHolderName: e.target.value })} />
            </label>
            <label>Bank Account Number (leave blank to keep existing)
              <input type="password" autoComplete="off" value={payoutForm.accountNumber}
                onChange={(e) => setPayoutForm({ ...payoutForm, accountNumber: e.target.value })} />
            </label>
            <div className="inlineRow">
              <label>IFSC Code
                <input placeholder="e.g. HDFC0001234" value={payoutForm.ifsc}
                  onChange={(e) => setPayoutForm({ ...payoutForm, ifsc: e.target.value })} />
              </label>
              <label>UPI ID (optional if bank set)
                <input placeholder="e.g. studio@okaxis" value={payoutForm.upiId}
                  onChange={(e) => setPayoutForm({ ...payoutForm, upiId: e.target.value })} />
              </label>
            </div>
            <label>Razorpay Linked Account ID (optional, for Razorpay Route)
              <input placeholder="acc_..." value={payoutForm.razorpayAccountId}
                onChange={(e) => setPayoutForm({ ...payoutForm, razorpayAccountId: e.target.value })} />
            </label>
            <button className="goldBtn full">Save Payout Details</button>
          </form>

          <form
            className="panel"
            onSubmit={(e) => {
              e.preventDefault();
              run(async () => {
                const d = await api("/artist/accept-terms", { method: "POST", body: JSON.stringify({ accepted: termsChecked }) });
                setArtist(d.artist);
              }, "Commission terms accepted.");
            }}
          >
            <h2>5. Commission terms</h2>
            <p className="muted small" style={{ margin: 0 }}>
              • 5.5% platform commission is charged to the artist on the product/service amount of COMPLETED orders only.<br />
              • Delivery charges are excluded from commission (0% fee on delivery).<br />
              • Payment gateway charges are included inside the 5.5% — no extra hidden deduction.<br />
              • Example: ₹1,000 product + ₹199 delivery = client pays ₹1,199 · commission ₹55 · your payout ₹1,144.
            </p>
            <label className="check">
              <input type="checkbox" checked={termsChecked} onChange={(e) => setTermsChecked(e.target.checked)} />
              I accept the 5.5% platform commission terms on completed orders
            </label>
            {artist.commissionTermsAcceptedAt && (
              <p className="muted small" style={{ margin: 0 }}>Accepted at: {artist.commissionTermsAcceptedAt}</p>
            )}
            <button className="goldBtn full" disabled={!termsChecked}>
              {artist.commissionTermsAccepted ? "Terms Accepted" : "Accept Commission Terms"}
            </button>
          </form>
        </div>
      </div>

      <h2>My orders &amp; payout breakdown</h2>
      {!orders.length && <p className="muted">No orders yet.</p>}
      {orders.map((o) => (
        <article className="panel orderCard" key={o.id}>
          <div className="rowBetween">
            <strong>{o.orderNumber}</strong>
            <span className="demoBadge">{o.status}</span>
          </div>
          <p>{o.customerName} · {o.service?.name} · {o.size}</p>
          <div className="breakdown">
            <span>Product amount <b>{money(o.productAmountPaise)}</b></span>
            <span>Delivery charge (0% fee) <b>{o.deliveryPaise ? money(o.deliveryPaise) : "Free"}</b></span>
            <span>Commission deducted (5.5% product only) <b>-{money(o.platformFeePaise)}</b></span>
            <span className="total">Your payout amount <b>{money(o.artistAmountPaise)}</b></span>
            <span>Paid by client / Remaining <b>{money(o.amountPaidPaise)} / {money(o.remainingPaise)}</b></span>
            <span>Payout status <b>{o.payoutStatus}</b></span>
          </div>

          {o.status === "PAID" && (
            <div className="actions">
              <button
                className="goldBtn small"
                onClick={() =>
                  run(async () => {
                    await api(`/orders/${o.id}/status`, { method: "PATCH", body: JSON.stringify({ status: "ACCEPTED" }) });
                    await loadOrders();
                  }, "Order accepted — you may now start making.")
                }
              >
                Accept Order
              </button>
              <button
                className="danger"
                onClick={() => {
                  const reason = prompt("Reason for rejecting this order:", "") || "Rejected by artist";
                  run(async () => {
                    await api(`/orders/${o.id}/status`, { method: "PATCH", body: JSON.stringify({ status: "REJECTED", reason }) });
                    await loadOrders();
                  }, "Order rejected and ledger reversed.");
                }}
              >
                Reject Order
              </button>
            </div>
          )}

          {["ACCEPTED", "MAKING", "DRYING/CURING", "PACKED", "SHIPPED", "DELIVERED"].includes(o.status) && (() => {
            const nextMap = {
              ACCEPTED: "MAKING",
              MAKING: "DRYING/CURING",
              "DRYING/CURING": "PACKED",
              PACKED: "SHIPPED",
              SHIPPED: "DELIVERED",
              DELIVERED: "COMPLETED",
            };
            const nextStep = nextMap[o.status];
            return (
              <div className="actions">
                {nextStep && (
                  <button
                    className="goldBtn small"
                    onClick={() =>
                      run(async () => {
                        await api(`/orders/${o.id}/status`, { method: "PATCH", body: JSON.stringify({ status: nextStep }) });
                        await loadOrders();
                      }, `Order moved to ${nextStep}.`)
                    }
                  >
                    Move to {nextStep}
                  </button>
                )}
              </div>
            );
          })()}
        </article>
      ))}
    </section>
  );
}
