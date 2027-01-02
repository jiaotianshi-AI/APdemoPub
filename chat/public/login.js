'use strict';
$('form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  showError();
  try {
    await api('/login', { method: 'POST', body: { password: $('password').value } });
    location.href = '/chat';
  } catch (e) { showError(e); }
});
