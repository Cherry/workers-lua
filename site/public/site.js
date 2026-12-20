// Copy buttons on code blocks, and a docs menu that starts closed on narrow screens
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
