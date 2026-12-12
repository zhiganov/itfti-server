// Copy link buttons on confirmation pages. Without this script the button stays
// hidden and the link stays selectable text.
for (const button of document.querySelectorAll('button[data-copy]')) {
  const source = document.getElementById(button.dataset.copy);
  if (!source) continue;
  const status = button.parentElement.querySelector('.copy-status');
  const select = () => {
    const range = document.createRange();
    range.selectNodeContents(source);
    const selection = getSelection();
    selection.removeAllRanges();
    selection.addRange(range);
  };
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(source.textContent);
      if (status) status.textContent = 'Copied.';
    } catch {
      // The clipboard can be unavailable. Select the link so it can be copied by hand.
      select();
      if (status) status.textContent = 'Couldn’t copy. The link is selected, so copy it by hand.';
    }
  });
  button.hidden = false;
}
