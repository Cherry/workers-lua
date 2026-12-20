// Copy buttons on code blocks, a docs menu that starts closed on narrow screens, and the theme toggle
for (const block of document.querySelectorAll('.prose .code')) {
	const button = document.createElement('button');
	button.type = 'button';
	button.className = 'copy';
	button.textContent = 'Copy';
	button.addEventListener('click', async () => {
		await navigator.clipboard.writeText(block.querySelector('code').textContent);
		button.textContent = 'Copied';
		setTimeout(() => {
			button.textContent = 'Copy';
		}, 1500);
	});
	block.append(button);
}

const sidebar = document.querySelector('.sidebar');
if (sidebar && matchMedia('(max-width: 760px)').matches) {
	sidebar.open = false;
}

// The toggle is in the page but hidden, as it does nothing without this: the CSS follows the system's theme until one is chosen here
const root = document.documentElement;
const systemDark = matchMedia('(prefers-color-scheme: dark)');
const toggle = document.querySelector('.theme');

function systemTheme() {
	return systemDark.matches ? 'dark' : 'light';
}

function otherTheme() {
	const current = root.dataset.theme ?? systemTheme();
	return current === 'dark' ? 'light' : 'dark';
}

function label() {
	toggle.title = `Switch to the ${otherTheme()} theme`;
	toggle.setAttribute('aria-label', toggle.title);
}

function remember(theme) {
	try {
		if (theme) {
			localStorage.setItem('theme', theme);
		} else {
			localStorage.removeItem('theme');
		}
	} catch {
		// storage is blocked, so the choice lasts for this page only
	}
}

// a page cached from before the toggle was added has none
if (toggle) {
	toggle.addEventListener('click', () => {
		const next = otherTheme();
		if (next === systemTheme()) {
			// choosing the system's own theme goes back to following it
			delete root.dataset.theme;
			remember(null);
		} else {
			root.dataset.theme = next;
			remember(next);
		}
		label();
	});
	systemDark.addEventListener('change', label);
	label();
	toggle.hidden = false;
}
