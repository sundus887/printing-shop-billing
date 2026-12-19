(function () {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const expiry = $('expiry'), status = $('status'), key = $('key');
  const renewButton = $('renew'), error = $('error');
  const showButton = $('showMachine'), copyButton = $('copyMachine');
  const machineResult = $('machineResult'), machineId = $('machineId');
  let machine = '', renewing = false;
  const messages = {
    SUBSCRIPTION_EXPIRED: 'Subscription expired. Please renew to continue.',
    LICENSE_NOT_FOUND: 'No existing license found. Contact your software provider to restore or activate your license.',
    LICENSE_CORRUPTED: 'The stored license is invalid or damaged. Contact your software provider.',
    INVALID_SIGNATURE: 'The license signature does not match this software. Request a valid signed license.',
    UNSIGNED_LICENSE: 'The license is not signed. Request a signed license from your software provider.',
    MACHINE_ID_MISMATCH: 'This license belongs to another computer.',
    INVALID_LICENSE_JSON: 'Please paste the complete signed license JSON.',
    INVALID_VALID_TILL: 'The license expiry date is invalid.',
    EXPIRY_NOT_IN_FUTURE: 'This renewal license has already expired.',
    DATE_TAMPER_DETECTED: 'The system date appears incorrect. Check your computer date and time.',
    UNREACHABLE: 'The license service is unavailable. Restart BillingPro and try again.',
    UNAUTHORIZED: 'This request is not allowed.',
    RENEW_FAILED: 'Renewal failed. Check the signed license and try again.',
    LICENSE_STATUS_UNAVAILABLE: 'Subscription status is unavailable. Please restart BillingPro.',
    MACHINE_ID_UNAVAILABLE: 'Could not read the Machine ID. Please restart BillingPro.',
  };
  function explain(reason, fallback) {
    const code = String(reason || '');
    return messages[code] || (code ? fallback + ' (' + code + ')' : fallback);
  }
  function setError(msg) {
    error.textContent = msg || '';
    error.hidden = !msg;
  }
  function fmtDate(iso) {
    const date = new Date(iso);
    if (!iso || !Number.isFinite(date.getTime())) return 'Unavailable';
    return date.toLocaleDateString('en-GB', {day:'2-digit', month:'long', year:'numeric'});
  }
  async function loadStatus() {
    try {
      const info = await window.renewal.getStatus();
      const lic = info && info.license;
      expiry.textContent = fmtDate(lic && (lic.validTill || lic.expiry));
      status.classList.toggle('good', !!(info && info.ok));
      status.textContent = info && info.ok ? 'Subscription is active.' :
        explain(info && (info.reason || info.error), 'Subscription status unavailable.');
    } catch {
      expiry.textContent = 'Unavailable';
      status.classList.remove('good');
      status.textContent = messages.UNREACHABLE;
    }
  }
  showButton.addEventListener('click', async () => {
    if (!machineResult.hidden) {
      machineResult.hidden = true;
      showButton.setAttribute('aria-expanded', 'false');
      showButton.textContent = 'Show Machine ID';
      return;
    }
    showButton.disabled = true;
    showButton.textContent = 'Reading Machine ID…';
    setError('');
    try {
      if (!machine) {
        const result = await window.renewal.getMachineId();
        if (!result || !result.ok || !result.machineId) throw new Error('MACHINE_ID_UNAVAILABLE');
        machine = result.machineId;
      }
      machineId.textContent = machine;
      machineResult.hidden = false;
      showButton.setAttribute('aria-expanded', 'true');
      showButton.textContent = 'Hide Machine ID';
    } catch {
      setError(messages.MACHINE_ID_UNAVAILABLE);
      showButton.textContent = 'Show Machine ID';
    } finally {
      showButton.disabled = false;
    }
  });
  copyButton.addEventListener('click', async () => {
    copyButton.disabled = true;
    setError('');
    try {
      const result = await window.renewal.copyMachineId();
      if (!result || !result.ok) throw new Error('COPY_FAILED');
      copyButton.textContent = 'Copied!';
      setTimeout(() => { copyButton.textContent = 'Copy'; }, 1500);
    } catch {
      setError('Copy failed. You can select and copy the displayed Machine ID manually.');
    } finally {
      copyButton.disabled = false;
    }
  });
  $('renewForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (renewing) return;
    setError('');
    const raw = key.value.trim();
    if (!raw) { setError('Please paste your signed license JSON.'); key.focus(); return; }
    // Preserve the existing supported signed-JSON and base64-encoded JSON input formats.
    try {
      const parsed = JSON.parse(raw.startsWith('{') ? raw : atob(raw));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.signature) {
        setError(messages.UNSIGNED_LICENSE); return;
      }
    } catch {
      setError(messages.INVALID_LICENSE_JSON); return;
    }
    renewing = true;
    renewButton.disabled = key.disabled = true;
    renewButton.textContent = 'Verifying license…';
    try {
      const result = await window.renewal.renew(raw);
      if (result && result.ok) {
        status.classList.add('good');
        status.textContent = 'Subscription renewed successfully.';
        return;
      }
      setError(explain(result && (result.error || result.reason), 'Renewal failed.'));
      await loadStatus();
    } catch {
      setError('Renewal could not be completed. Restart BillingPro and check its status.');
      await loadStatus();
    } finally {
      renewing = false;
      renewButton.disabled = key.disabled = false;
      renewButton.textContent = 'Renew Subscription';
    }
  });
  loadStatus();
})();