(function() {
    const config = window.MEDITUBE_CONFIG || {};
    const configured = Boolean(config.SUPABASE_URL && config.SUPABASE_ANON_KEY) && !config.SUPABASE_URL.includes("YOUR-PROJECT-REF") && !config.SUPABASE_ANON_KEY.includes("YOUR-ANON-KEY") && Boolean(window.supabase);
    const client = configured && window.supabase ? window.supabase.createClient(config.SUPABASE_URL, config.SUPABASE_ANON_KEY) : null;
    function initials(name) {
        const words = String(name || "Caregiver").trim().split(/\s+/).filter(Boolean).slice(0, 2);
        return words.map(word => word.charAt(0).toUpperCase()).join("") || "U";
    }
    function applyUser(user, profile) {
        const name = profile?.full_name || user?.user_metadata?.full_name || user?.email?.split("@")[0] || "Caregiver";
        const role = profile?.role === "admin" ? "Administrator" : "Caregiver";
        const email = user?.email || "";
        document.querySelectorAll("[data-user-name]").forEach(element => {
            element.textContent = name;
        });
        document.querySelectorAll("[data-user-initials]").forEach(element => {
            element.textContent = initials(name);
        });
        document.querySelectorAll("[data-user-email]").forEach(element => {
            element.textContent = email;
        });
        document.querySelectorAll("[data-user-role]").forEach(element => {
            element.textContent = role;
        });
        const greeting = document.querySelector("#greetingTitle");
        if (greeting) {
            greeting.dataset.name = name;
            if (greeting.firstChild) {
                greeting.firstChild.textContent = `Hello, ${name} `;
            }
        }
    }
    async function requireAuth() {
        if (!configured || !client) {
            window.location.replace("login.html?config=1");
            return null;
        }
        let {data: {session: session}} = await client.auth.getSession();
        if (!session && config.DEMO_MODE) {
            if (!config.DEMO_EMAIL || !config.DEMO_PASSWORD) {
                window.location.replace("login.html?demo=1");
                return null;
            }
            const {data: data, error: error} = await client.auth.signInWithPassword({
                email: config.DEMO_EMAIL,
                password: config.DEMO_PASSWORD
            });
            if (error) {
                console.error("Demo sign-in failed:", error.message);
                window.location.replace("login.html?demo=1");
                return null;
            }
            session = data.session;
        }
        if (!session) {
            window.location.replace("login.html");
            return null;
        }
        const {data: profile, error: profileError} = await client.from("profiles").select("full_name, role, active").eq("id", session.user.id).maybeSingle();
        if (profileError?.code === "PGRST205" || /could not find the table/i.test(profileError?.message || "")) {
            await client.auth.signOut();
            window.location.replace("login.html?setup=1");
            return null;
        }
        if (profile && profile.active === false) {
            await client.auth.signOut();
            window.location.replace("login.html?disabled=1");
            return null;
        }
        return {
            session: session,
            profile: profile
        };
    }
    function wireLogout() {
        const link = document.querySelector("#logoutLink");
        if (!link) return;
        link.addEventListener("click", async event => {
            event.preventDefault();
            if (client) {
                await client.auth.signOut();
            }
            window.location.replace("login.html?logout=1");
        });
    }
    window.meditube = {
        config: config,
        configured: configured,
        client: client,
        requireAuth: requireAuth,
        applyUser: applyUser,
        wireLogout: wireLogout,
        initials: initials
    };
})();