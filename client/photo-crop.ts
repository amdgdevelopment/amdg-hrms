// Frames a staff photo as a 3:4 portrait before upload: drag to move, slider to zoom.
// The chosen part replaces the selected file, so the normal form upload sends it.
(function () {
  var W = 600, H = 800;
  document.querySelectorAll<HTMLInputElement>('input[type="file"][data-crop="3x4"]').forEach(function (input) {
    var box = document.createElement('div'); box.className = 'crop'; box.hidden = true;
    var canvas = document.createElement('canvas'); canvas.width = W; canvas.height = H;
    canvas.setAttribute('aria-label', 'Photo preview. Drag to reposition.');
    var zoom = document.createElement('input'); zoom.type = 'range'; zoom.min = '1'; zoom.max = '3'; zoom.step = '0.01'; zoom.setAttribute('aria-label', 'Zoom');
    box.appendChild(canvas); box.appendChild(zoom);
    input.parentNode!.insertBefore(box, input.nextSibling);
    var ctx = canvas.getContext('2d')!, img: HTMLImageElement | null = null, x = 0, y = 0, drag: { x: number; y: number } | null = null;

    function scale() { return Math.max(W / img!.width, H / img!.height) * Number(zoom.value); }
    function draw() {
      var s = scale(), w = img!.width * s, h = img!.height * s;
      x = Math.min(0, Math.max(W - w, x)); y = Math.min(0, Math.max(H - h, y)); // keep the frame filled
      ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, W, H);
      ctx.drawImage(img!, x, y, w, h);
    }
    function commit() {
      if (!window.DataTransfer) return; // very old browsers: the server crops instead
      canvas.toBlob(function (blob) {
        if (!blob) return;
        var dt = new DataTransfer();
        dt.items.add(new File([blob], 'photo.jpg', { type: 'image/jpeg' }));
        input.files = dt.files;
      }, 'image/jpeg', 0.9);
    }

    input.addEventListener('change', function () {
      var file = input.files && input.files[0];
      box.hidden = true; img = null;
      if (!file) return;
      var reader = new FileReader();
      reader.onload = function () {
        var i = new Image();
        i.onload = function () {
          img = i; zoom.value = '1';
          var s = scale(); x = (W - i.width * s) / 2; y = (H - i.height * s) / 2;
          box.hidden = false; draw(); commit();
        };
        i.src = reader.result as string;
      };
      reader.readAsDataURL(file);
    });
    zoom.addEventListener('input', function () {
      if (!img) return;
      var before = canvas.dataset.s ? Number(canvas.dataset.s) : Math.max(W / img.width, H / img.height);
      var after = scale(), k = after / before;
      x = W / 2 - (W / 2 - x) * k; y = H / 2 - (H / 2 - y) * k; // zoom around the middle
      canvas.dataset.s = String(after); draw();
    });
    zoom.addEventListener('change', commit);
    input.addEventListener('change', function () { delete canvas.dataset.s; });
    canvas.addEventListener('pointerdown', function (e) { if (img) { drag = { x: e.clientX, y: e.clientY }; canvas.setPointerCapture(e.pointerId); } });
    canvas.addEventListener('pointermove', function (e) {
      if (!drag) return;
      var k = W / canvas.clientWidth;
      x += (e.clientX - drag.x) * k; y += (e.clientY - drag.y) * k; drag = { x: e.clientX, y: e.clientY }; draw();
    });
    ['pointerup', 'pointercancel'].forEach(function (ev) { canvas.addEventListener(ev, function () { if (drag) { drag = null; commit(); } }); });
  });
})();
