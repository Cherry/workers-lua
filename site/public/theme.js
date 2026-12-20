// Loaded in the head without defer, so a theme chosen with the toggle is set before the page first paints
try {
	const theme = localStorage.getItem('theme');
	if (theme === 'light' || theme === 'dark') {
		document.documentElement.dataset.theme = theme;
	}
} catch {
	// storage is blocked, so the page follows the system's theme
}
