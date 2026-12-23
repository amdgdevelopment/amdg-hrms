// Asks the phone for its position and submits it for the same-location check.
(function () {
  var found = document.getElementById('locForm') as HTMLFormElement | null;
  if (!found) return;
  var form = found;
  var fields = form.elements as HTMLFormControlsCollection & { lat: HTMLInputElement; lng: HTMLInputElement; acc: HTMLInputElement };
  var busy = document.getElementById('locBusy')!;
  var msg = document.getElementById('locMsg')!;
  var secure = document.getElementById('locSecure')!;
  var retry = document.getElementById('locRetry')!;

  function fail(text: string) {
    busy.hidden = true; msg.textContent = text; msg.hidden = false; retry.hidden = false;
  }
  function send(p: GeolocationPosition) {
    busy.textContent = 'Location found – marking attendance…';
    fields.lat.value = String(p.coords.latitude);
    fields.lng.value = String(p.coords.longitude);
    fields.acc.value = String(p.coords.accuracy);
    form.submit();
  }
  function ask() {
    msg.hidden = true; retry.hidden = true; busy.hidden = false;
    busy.textContent = '📍 Checking your location… tap Allow if your phone asks.';
    navigator.geolocation.getCurrentPosition(send, function (e) {
      if (e && e.code === 1) fail('Location permission is blocked. Allow location for this site in your browser settings (lock icon → Permissions), then tap Try again.');
      else if (e && e.code === 3) fail('Your phone took too long to find its location. Move near a window, turn on GPS, then tap Try again.');
      else fail('Your phone could not find its location. Turn on location / GPS, then tap Try again.');
    }, { enableHighAccuracy: true, timeout: 25000, maximumAge: 0 });
  }

  if (!window.isSecureContext || !navigator.geolocation) {
    busy.hidden = true; secure.hidden = false; return;
  }
  retry.addEventListener('click', ask);
  ask();
})();
