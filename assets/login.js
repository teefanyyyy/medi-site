(function() {
    const {client: client, configured: configured, config: config} = window.meditube || {};
    const params = new URLSearchParams(window.location.search);
    const loginForm = document.querySelector("#loginForm");
    const registerForm = document.querySelector("#registerForm");
    const title = document.querySelector("#loginTitle");
    const subtitle = document.querySelector("#loginSubtitle");
    const message = document.querySelector("#loginMessage");
    const loginSwitch = document.querySelector("#loginSwitch");
    const registerSwitch = document.querySelector("#registerSwitch");
    let mode = params.get("mode") === "register" ? "register" : "login";
    function showMessage(text, kind = "error") {
        message.textContent = text;
        message.hidden = false;
        message.classList.toggle("login-success", kind === "success");
    }
    function setMode(nextMode) {
        mode = nextMode === "register" ? "register" : "login";
        loginForm.hidden = mode !== "login";
        registerForm.hidden = mode !== "register";
        loginSwitch.hidden = mode === "register";
        registerSwitch.hidden = mode !== "register";
        title.textContent = mode === "register" ? "Create your account" : "Welcome back";
        subtitle.textContent = mode === "register" ? "Register to start managing medication care." : "Sign in to manage medication care.";
        document.title = `${mode === "register" ? "Create account" : "Sign in"} · MediTube`;
        const url = new URL(window.location.href);
        if (mode === "register") {
            url.searchParams.set("mode", "register");
        } else {
            url.searchParams.delete("mode");
        }
        window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    function friendlyError(error) {
        const text = String(error?.message || error || "");
        if (/invalid login credentials/i.test(text)) return "Email or password is incorrect.";
        if (/email not confirmed/i.test(text)) return "Please confirm your email address before signing in.";
        if (/user already registered/i.test(text)) return "An account with that email already exists.";
        if (/password should be at least/i.test(text)) return "Password must be at least 8 characters long.";
        if (/rate limit/i.test(text)) return "Too many attempts. Please wait a moment and try again.";
        if (/failed to fetch|network/i.test(text)) return "Could not reach Supabase. Check your connection and configuration.";
        return text || "Something went wrong. Please try again.";
    }
    function setBusy(form, busy) {
        const button = form.querySelector('button[type="submit"]');
        if (button) button.disabled = busy;
    }
    setMode(mode);
    if (!configured) {
        showMessage(window.supabase ? "Supabase is not configured yet. Open assets/config.js and add your project URL and anon key." : "Could not load the Supabase client. Check your connection and reload the page.", "error");
        loginForm.querySelector('button[type="submit"]').disabled = true;
        registerForm.querySelector('button[type="submit"]').disabled = true;
        return;
    }
    if (params.has("config")) {
        const url = new URL(window.location.href);
        url.searchParams.delete("config");
        window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
    if (params.get("logout")) {
        showMessage("You have been signed out.", "success");
    } else if (params.get("disabled")) {
        showMessage("This account is disabled. Ask an administrator to activate it.", "error");
    } else if (params.get("setup")) {
        showMessage("Supabase is connected, but the database tables are missing. Run supabase/migrations/001_meditube.sql in the Supabase SQL editor, then reload.", "error");
    } else if (params.get("demo")) {
        showMessage("Automatic demo sign-in failed. Check DEMO_EMAIL and DEMO_PASSWORD in assets/config.js, and make sure that user exists and is confirmed in Supabase.", "error");
        if (config?.DEMO_EMAIL) {
            document.querySelector("#loginEmail").value = config.DEMO_EMAIL;
        }
    }
    client.auth.getSession().then(({data: {session: session}}) => {
        if (session) window.location.replace("index.html");
    });
    document.querySelector("#switchToRegister").addEventListener("click", event => {
        event.preventDefault();
        setMode("register");
    });
    document.querySelector("#switchToLogin").addEventListener("click", event => {
        event.preventDefault();
        setMode("login");
    });
    loginForm.addEventListener("submit", async event => {
        event.preventDefault();
        message.hidden = true;
        setBusy(loginForm, true);
        const email = document.querySelector("#loginEmail").value.trim();
        const password = document.querySelector("#loginPassword").value;
        const {error: error} = await client.auth.signInWithPassword({
            email: email,
            password: password
        });
        setBusy(loginForm, false);
        if (error) {
            showMessage(friendlyError(error));
            return;
        }
        window.location.replace("index.html");
    });
    registerForm.addEventListener("submit", async event => {
        event.preventDefault();
        message.hidden = true;
        const fullName = document.querySelector("#registerName").value.trim();
        const email = document.querySelector("#registerEmail").value.trim();
        const password = document.querySelector("#registerPassword").value;
        const confirm = document.querySelector("#registerConfirm").value;
        if (fullName.length < 2 || fullName.length > 100) {
            showMessage("Please enter your full name (2–100 characters).");
            return;
        }
        if (password.length < 8) {
            showMessage("Password must be at least 8 characters long.");
            return;
        }
        if (password !== confirm) {
            showMessage("Passwords do not match.");
            return;
        }
        setBusy(registerForm, true);
        const {data: data, error: error} = await client.auth.signUp({
            email: email,
            password: password,
            options: {
                data: {
                    full_name: fullName
                },
                emailRedirectTo: new URL("index.html", window.location.href).href
            }
        });
        setBusy(registerForm, false);
        if (error) {
            showMessage(friendlyError(error));
            return;
        }
        if (data.session) {
            window.location.replace("index.html");
            return;
        }
        showMessage("Account created. Check your email to confirm it, then sign in. If email confirmation is disabled, you can sign in now.", "success");
        setMode("login");
    });
})();