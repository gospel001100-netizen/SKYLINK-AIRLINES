// SKYLINK LOGISTICS - REAL PAYSTACK + PERMANENT MONGODB RECORDS
// Designed to be installed alongside the existing SKYLINK AIRLINES V9 server.
// Does not modify existing Airlines booking logic.

const crypto = require('crypto');

let QRCode = null;
try {
  QRCode = require('qrcode');
} catch (e) {
  console.log('QRCode package not available.');
}

let mongoose = null;
try {
  mongoose = require('mongoose');
} catch (e) {
  console.log('Mongoose not available.');
}

let DateTime = null;
try {
  DateTime = require('luxon').DateTime;
} catch (e) {
  console.log('Luxon not available.');
}

const LOGISTICS_PRICE_NGN = 3000;
const LOGISTICS_AMOUNT_KOBO = LOGISTICS_PRICE_NGN * 100;

let LogisticsModel = null;
let logisticsReady = false;

/*
|--------------------------------------------------------------------------
| Helpers
|--------------------------------------------------------------------------
*/

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function clean(value, max = 500) {
  return String(value == null ? '' : value).trim().slice(0, max);
}

function makeTrackingCode() {
  return (
    'SLK-' +
    Date.now().toString(36).toUpperCase() +
    '-' +
    crypto.randomBytes(3).toString('hex').toUpperCase()
  );
}

function makeShipmentId() {
  return (
    'SLS-' +
    Date.now().toString(36).toUpperCase() +
    '-' +
    crypto.randomBytes(3).toString('hex').toUpperCase()
  );
}

function makeReference() {
  return (
    'SLKLOG-' +
    Date.now().toString(36).toUpperCase() +
    crypto.randomBytes(4).toString('hex').toUpperCase()
  );
}

function baseUrl(req) {
  const configured = String(
    process.env.PUBLIC_BASE_URL || 'https://www.skylinkairlines.com.ng'
  ).trim();

  return configured.replace(/\/+$/, '');
}

function trackingUrl(req, tracking) {
  return baseUrl(req) + '/logistics/track/' + encodeURIComponent(tracking);
}

function nowISO() {
  return new Date().toISOString();
}

function formatDate(iso, zone) {
  try {
    if (DateTime) {
      return DateTime.fromISO(iso, { zone: zone || 'UTC' }).toFormat(
        'dd LLL yyyy, hh:mm a ZZZZ'
      );
    }

    return new Date(iso).toLocaleString('en-US', {
      timeZone: zone || 'UTC',
      dateStyle: 'medium',
      timeStyle: 'short'
    });
  } catch (e) {
    return new Date(iso).toISOString();
  }
}

function haversine(lat1, lon1, lat2, lon2) {
  const R = 6371;

  const p1 = Number(lat1) * Math.PI / 180;
  const p2 = Number(lat2) * Math.PI / 180;

  const dLat = (Number(lat2) - Number(lat1)) * Math.PI / 180;
  const dLon = (Number(lon2) - Number(lon1)) * Math.PI / 180;

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(p1) *
      Math.cos(p2) *
      Math.sin(dLon / 2) ** 2;

  return Math.round(
    R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
  );
}

/*
|--------------------------------------------------------------------------
| MongoDB
|--------------------------------------------------------------------------
*/

function createModel() {
  if (!mongoose || !mongoose.connection) return null;

  if (mongoose.models.SkylinkLogisticsShipment) {
    return mongoose.models.SkylinkLogisticsShipment;
  }

  const schema = new mongoose.Schema(
    {
      shipmentId: {
        type: String,
        unique: true,
        index: true
      },

      tracking: {
        type: String,
        unique: true,
        index: true
      },

      paymentReference: {
        type: String,
        unique: true,
        sparse: true,
        index: true
      },

      customerName: String,
      customerEmail: String,
      customerPhone: String,
      receiverName: String,

      originCountry: String,
      originCity: String,
      originAddress: String,

      destinationCountry: String,
      destinationCity: String,
      destinationAddress: String,

      originLat: Number,
      originLon: Number,

      destinationLat: Number,
      destinationLon: Number,

      originTimezone: String,
      destinationTimezone: String,

      distanceKm: Number,

      packageDescription: String,
      packageWeight: String,
      packageQuantity: String,
      shipDate: String,
      shipTime: String,

      status: {
        type: String,
        default: 'Payment Pending'
      },

      paymentStatus: {
        type: String,
        default: 'pending'
      },

      paymentVerified: {
        type: Boolean,
        default: false
      },

      currency: {
        type: String,
        default: 'NGN'
      },

      amountKobo: {
        type: Number,
        default: LOGISTICS_AMOUNT_KOBO
      },

      paystackReference: String,

      createdAt: String,
      paidAt: String,
      updatedAt: String,

      approvedAt: String,
      approvalText: {
        type: String,
        default: 'Electronically approved by Skylink Logistics'
      }
    },
    {
      collection: 'skylink_logistics_shipments',
      timestamps: false
    }
  );

  return mongoose.model(
    'SkylinkLogisticsShipment',
    schema
  );
}

async function initLogisticsDB() {
  if (!mongoose) {
    console.log('SKYLINK LOGISTICS: mongoose unavailable.');
    return;
  }

  if (mongoose.connection.readyState === 1) {
    LogisticsModel = createModel();
    logisticsReady = !!LogisticsModel;
    return;
  }

  if (!process.env.MONGODB_URI) {
    console.log(
      'SKYLINK LOGISTICS WARNING: MONGODB_URI is not configured.'
    );
    console.log(
      'Logistics requires MongoDB for permanent production records.'
    );
    return;
  }

  try {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect(process.env.MONGODB_URI);
    }

    LogisticsModel = createModel();
    logisticsReady = !!LogisticsModel;

    console.log('SKYLINK LOGISTICS MongoDB ready.');
  } catch (err) {
    console.error(
      'SKYLINK LOGISTICS MongoDB error:',
      err.message
    );
  }
}

/*
|--------------------------------------------------------------------------
| Paystack
|--------------------------------------------------------------------------
*/

function getPaystackSecret() {
  return String(process.env.PAYSTACK_SECRET_KEY || '').trim();
}

async function paystackRequest(endpoint, options = {}) {
  const secret = getPaystackSecret();

  if (!secret) {
    throw new Error(
      'PAYSTACK_SECRET_KEY is not configured on the server.'
    );
  }

  const response = await fetch(
    'https://api.paystack.co' + endpoint,
    {
      ...options,
      headers: {
        Authorization: 'Bearer ' + secret,
        'Content-Type': 'application/json',
        ...(options.headers || {})
      }
    }
  );

  let data;

  try {
    data = await response.json();
  } catch (e) {
    throw new Error(
      'Paystack returned an invalid response.'
    );
  }

  if (!response.ok || !data.status) {
    throw new Error(
      data.message || 'Paystack request failed.'
    );
  }

  return data;
}

/*
|--------------------------------------------------------------------------
| Find shipment
|--------------------------------------------------------------------------
*/

async function findShipment(code) {
  if (!code) return null;

  if (LogisticsModel) {
    try {
      const doc = await LogisticsModel.findOne({
        $or: [
          { tracking: code },
          { shipmentId: code },
          { paymentReference: code },
          { paystackReference: code }
        ]
      });

      if (doc) return doc.toObject();
    } catch (e) {
      console.error(
        'Logistics MongoDB lookup:',
        e.message
      );
    }
  }

  return null;
}

/*
|--------------------------------------------------------------------------
| Save shipment
|--------------------------------------------------------------------------
*/

async function saveShipment(record) {
  if (!LogisticsModel) {
    throw new Error(
      'Logistics database is not ready. Configure MONGODB_URI on Render.'
    );
  }

  record.updatedAt = nowISO();

  const saved = await LogisticsModel.findOneAndUpdate(
    { tracking: record.tracking },
    record,
    {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true
    }
  );

  return saved.toObject();
}

/*
|--------------------------------------------------------------------------
| Electronic approval
|--------------------------------------------------------------------------
*/

function approvalMarkup(record) {
  return `
    <div style="
      margin-top:20px;
      border:1px solid #cbd5e1;
      border-radius:12px;
      padding:14px;
      background:#f8fafc;
    ">
      <div style="
        font-size:10px;
        font-weight:900;
        letter-spacing:1px;
        color:#64748b;
        text-transform:uppercase;
      ">
        Skylink Logistics Approval
      </div>

      <div style="
        font-family:cursive;
        font-size:26px;
        font-style:italic;
        font-weight:700;
        color:#0f2e6d;
        margin-top:5px;
      ">
        Skylink
      </div>

      <div style="
        font-size:11px;
        font-weight:800;
        color:#166534;
        margin-top:2px;
      ">
        ✓ Electronically Approved
      </div>

      <div style="
        font-size:10px;
        color:#64748b;
        margin-top:5px;
      ">
        ${escapeHtml(record.approvedAt || '')}
      </div>
    </div>
  `;
}

/*
|--------------------------------------------------------------------------
| Customer Logistics Home
|--------------------------------------------------------------------------
*/

function logisticsHome(req, res, airports) {
  const locations = Array.isArray(airports)
    ? airports
    : [];

  const locationJSON = JSON.stringify(
    locations.map(a => ({
      code: a.code,
      city: a.city,
      country: a.country,
      name: a.name,
      tz: a.tz,
      lat: a.lat,
      lon: a.lon
    }))
  );

  res.send(`
<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport"
      content="width=device-width,initial-scale=1">

<title>Skylink Logistics</title>

<style>
*{box-sizing:border-box}

body{
  margin:0;
  background:#f1f5f9;
  font-family:Arial,Helvetica,sans-serif;
  color:#0f172a;
}

.wrap{
  width:100%;
  min-height:100vh;
  padding:14px;
  display:flex;
  justify-content:center;
}

.card{
  width:100%;
  max-width:620px;
  background:#fff;
  border:1px solid #e2e8f0;
  border-radius:20px;
  padding:24px;
  box-shadow:0 10px 35px rgba(0,0,0,.08);
}

.logo{
  text-align:center;
  font-size:24px;
  font-weight:900;
  color:#0f2e6d;
}

.logo span{
  color:#facc15;
}

.sub{
  text-align:center;
  color:#64748b;
  font-size:11px;
  font-weight:800;
  letter-spacing:.8px;
  margin-top:5px;
  margin-bottom:24px;
}

.section{
  margin-top:22px;
  padding-top:18px;
  border-top:1px solid #e2e8f0;
}

h2{
  font-size:16px;
  margin:0 0 14px;
}

label{
  display:block;
  font-size:12px;
  font-weight:900;
  margin:14px 0 6px;
}

input,textarea{
  width:100%;
  border:1.5px solid #dbe3ec;
  border-radius:11px;
  padding:14px;
  font-size:16px;
  outline:none;
  background:#f8fafc;
}

textarea{
  min-height:80px;
  resize:vertical;
}

input:focus,
textarea:focus{
  border-color:#0f2e6d;
  background:#fff;
}

.location{
  position:relative;
}

.suggestions{
  display:none;
  position:absolute;
  left:0;
  right:0;
  top:100%;
  background:#fff;
  border:1px solid #dbe3ec;
  border-radius:10px;
  z-index:50;
  max-height:200px;
  overflow:auto;
  box-shadow:0 10px 25px rgba(0,0,0,.1);
}

.suggestions div{
  padding:12px;
  border-bottom:1px solid #f1f5f9;
  cursor:pointer;
  font-size:13px;
  font-weight:700;
}

.price{
  margin-top:20px;
  padding:16px;
  border-radius:12px;
  background:#eff6ff;
  border:1px solid #bfdbfe;
  text-align:center;
}

.price small{
  display:block;
  color:#475569;
  font-size:11px;
  font-weight:800;
}

.price strong{
  display:block;
  margin-top:5px;
  color:#0f2e6d;
  font-size:25px;
}

.pay{
  width:100%;
  border:0;
  border-radius:12px;
  padding:16px;
  margin-top:16px;
  background:#0f2e6d;
  color:#fff;
  font-size:16px;
  font-weight:900;
  cursor:pointer;
}

.pay:disabled{
  opacity:.55;
}

.notice{
  margin-top:12px;
  font-size:11px;
  color:#64748b;
  text-align:center;
  line-height:1.5;
}

.trackBox{
  margin-top:24px;
  padding-top:20px;
  border-top:1px solid #e2e8f0;
}

.trackRow{
  display:flex;
  gap:8px;
}

.trackRow input{
  min-width:0;
}

.trackBtn{
  border:0;
  background:#16a34a;
  color:#fff;
  border-radius:10px;
  padding:0 18px;
  font-weight:900;
}

.msg{
  margin-top:12px;
  text-align:center;
  font-size:12px;
  font-weight:800;
}

@media(max-width:480px){
  .card{
    padding:18px;
  }

  .trackRow{
    flex-direction:column;
  }

  .trackBtn{
    min-height:48px;
  }
}
</style>
</head>

<body>

<div class="wrap">
<div class="card">

<div class="logo">
  SKYLINK <span>LOGISTICS</span>
</div>

<div class="sub">
  SHIPMENT BOOKING & TRACKING
</div>

<form id="logisticsForm">

<label>Customer Name *</label>
<input
  id="customerName"
  required
  maxlength="120"
  placeholder="Full name">

<label>Email *</label>
<input
  id="customerEmail"
  type="email"
  required
  maxlength="160"
  placeholder="Email address">

<label>Phone *</label>
<input
  id="customerPhone"
  required
  maxlength="40"
  placeholder="Phone number">

<label>Receiver Name *</label>
<input
  id="receiverName"
  required
  maxlength="120"
  placeholder="Receiver full name">

<div class="section">

<h2>Shipment Route</h2>

<label>From *</label>

<div class="location">
<input
  id="origin"
  required
  autocomplete="off"
  placeholder="City / airport">

<div
  id="originSuggestions"
  class="suggestions">
</div>
</div>

<label>To *</label>

<div class="location">
<input
  id="destination"
  required
  autocomplete="off"
  placeholder="City / airport">

<div
  id="destinationSuggestions"
  class="suggestions">
</div>
</div>

<label>Origin Address</label>
<textarea
  id="originAddress"
  maxlength="500"
  placeholder="Pickup / origin address"></textarea>

<label>Destination Address</label>
<textarea
  id="destinationAddress"
  maxlength="500"
  placeholder="Delivery / destination address"></textarea>

<label>Shipment Date</label>
<input
  id="shipDate"
  type="date"
  required
>

<label>Shipment Time</label>
<input
  id="shipTime"
  type="time"
  required
>

</div>

<div class="section">

<h2>Package Information</h2>

<label>Description *</label>
<input
  id="packageDescription"
  required
  maxlength="250"
  placeholder="e.g. Documents, clothing, electronics">

<label>Weight</label>
<input
  id="packageWeight"
  maxlength="50"
  placeholder="e.g. 2 KG">

<label>Quantity</label>
<input
  id="packageQuantity"
  maxlength="30"
  placeholder="e.g. 1">

</div>

<div class="price">
  <small>LOGISTICS SERVICE FEE</small>
  <strong>NGN 3,000</strong>
</div>

<button
  id="payButton"
  class="pay"
  type="submit">
  Continue to Secure Payment
</button>

<div class="notice">
  Payment is processed securely through Paystack.
  The receipt generated after successful payment does not display
  the service fee.
</div>

</form>

<div class="trackBox">

<h2>Track a Shipment</h2>

<div class="trackRow">
<input
  id="trackingInput"
  placeholder="SLK-XXXXXXXX">
<button
  class="trackBtn"
  type="button"
  onclick="trackShipment()">
  Track
</button>
</div>

<div
  id="message"
  class="msg">
</div>

</div>

</div>
</div>

<script src="https://js.paystack.co/v1/inline.js"><\/script>

<script>

const locations = ${locationJSON};

let selectedOrigin = null;
let selectedDestination = null;
let paymentReference = null;

function setupLocation(inputId, boxId, setter){

  const input = document.getElementById(inputId);
  const box = document.getElementById(boxId);

  input.addEventListener("input", function(){

    const q = input.value.trim().toLowerCase();

    selectedOrigin = inputId === "origin"
      ? null
      : selectedOrigin;

    selectedDestination = inputId === "destination"
      ? null
      : selectedDestination;

    if(!q){
      box.style.display = "none";
      return;
    }

    const results = locations
      .filter(function(a){
        return (
          (a.code+" "+a.city+" "+a.country+" "+a.name)
          .toLowerCase()
          .includes(q)
        );
      })
      .slice(0,10);

    if(!results.length){
      box.style.display = "none";
      return;
    }

    box.innerHTML = results.map(function(a){

      return '<div data-code="' +
        a.code +
        '">' +
        '<b>' + a.code + '</b> - ' +
        a.city + ', ' +
        a.country +
        ' - ' +
        a.name +
        '</div>';

    }).join("");

    box.style.display = "block";

    box.querySelectorAll("div").forEach(function(el){

      el.addEventListener("click", function(){

        const a = locations.find(
          function(x){
            return x.code === el.dataset.code;
          }
        );

        if(!a) return;

        setter(a);

        input.value =
          a.code +
          " - " +
          a.city +
          ", " +
          a.country;

        box.style.display = "none";
      });

    });

  });
}

setupLocation(
  "origin",
  "originSuggestions",
  function(a){
    selectedOrigin = a;
  }
);

setupLocation(
  "destination",
  "destinationSuggestions",
  function(a){
    selectedDestination = a;
  }
);

function trackShipment(){

  const code =
    document.getElementById("trackingInput")
    .value.trim();

  if(!code){
    document.getElementById("message").innerText =
      "Enter your tracking number.";
    return;
  }

  window.location.href =
    "/logistics/track/" +
    encodeURIComponent(code);
}

document
  .getElementById("logisticsForm")
  .addEventListener("submit", async function(e){

    e.preventDefault();

    const button =
      document.getElementById("payButton");

    if(!selectedOrigin || !selectedDestination){

      document.getElementById("message").innerText =
        "Please select a valid origin and destination.";

      return;
    }

    if(
      selectedOrigin.code ===
      selectedDestination.code
    ){

      document.getElementById("message").innerText =
        "Origin and destination cannot be the same.";

      return;
    }

    button.disabled = true;
    button.innerText =
      "Preparing Secure Payment...";

    const payload = {

      customerName:
        document.getElementById("customerName")
        .value.trim(),

      customerEmail:
        document.getElementById("customerEmail")
        .value.trim(),

      customerPhone:
        document.getElementById("customerPhone")
        .value.trim(),

      receiverName:
        document.getElementById("receiverName")
        .value.trim(),

      originCountry:
        selectedOrigin.country,

      originCity:
        selectedOrigin.city,

      originAddress:
        document.getElementById("originAddress")
        .value.trim(),

      destinationCountry:
        selectedDestination.country,

      destinationCity:
        selectedDestination.city,

      destinationAddress:
        document.getElementById("destinationAddress")
        .value.trim(),

      originLat:
        selectedOrigin.lat,

      originLon:
        selectedOrigin.lon,

      destinationLat:
        selectedDestination.lat,

      destinationLon:
        selectedDestination.lon,

      originTimezone:
        selectedOrigin.tz,

      destinationTimezone:
        selectedDestination.tz,

      packageDescription:
        document.getElementById("packageDescription")
        .value.trim(),

      packageWeight:
        document.getElementById("packageWeight")
        .value.trim(),

      packageQuantity:
        document.getElementById("packageQuantity")
        .value.trim(),

      shipDate:
        document.getElementById("shipDate")
        .value.trim(),

      shipTime:
        document.getElementById("shipTime")
        .value.trim()

    };

    try{

      const response =
        await fetch(
          "/api/logistics/payment/initialize",
          {
            method:"POST",
            headers:{
              "Content-Type":"application/json"
            },
            body:JSON.stringify(payload)
          }
        );

      const data = await response.json();

      if(!response.ok || !data.status){

        throw new Error(
          data.error ||
          "Unable to initialize payment."
        );
      }

      paymentReference =
        data.reference;

      if(
        typeof PaystackPop ===
        "undefined"
      ){

        throw new Error(
          "Paystack checkout failed to load."
        );
      }

      const handler =
        PaystackPop.setup({

          key:
            data.publicKey,

          email:
            payload.customerEmail,

          amount:
            data.amount,

          currency:"NGN",

          ref:
            data.reference,

          callback:
            function(response){

              verifyPayment(
                response.reference,
                button
              );

            },

          onClose:
            function(){

              button.disabled = false;

              button.innerText =
                "Continue to Secure Payment";

            }

        });

      handler.openIframe();

    }catch(err){

      button.disabled = false;

      button.innerText =
        "Continue to Secure Payment";

      document.getElementById("message")
        .innerText =
        err.message ||
        "Payment initialization failed.";

    }

  });

async function verifyPayment(reference, button){

  button.disabled = true;
  button.innerText =
    "Verifying Payment...";

  try{

    const response =
      await fetch(
        "/api/logistics/payment/verify",
        {
          method:"POST",
          headers:{
            "Content-Type":"application/json"
          },
          body:JSON.stringify({
            reference:reference
          })
        }
      );

    const data =
      await response.json();

    if(
      !response.ok ||
      !data.status ||
      !data.receiptUrl
    ){

      throw new Error(
        data.error ||
        "Payment verification failed."
      );

    }

    window.location.href =
      data.receiptUrl;

  }catch(err){

    button.disabled = false;

    button.innerText =
      "Continue to Secure Payment";

    document.getElementById("message")
      .innerText =
      err.message ||
      "Unable to verify payment.";

  }

}

document.addEventListener(
  "click",
  function(e){

    if(!e.target.closest(".location")){

      document
        .querySelectorAll(".suggestions")
        .forEach(function(x){
          x.style.display = "none";
        });

    }

  }
);

<\/script>

</body>
</html>
`);
}

/*
|--------------------------------------------------------------------------
| Payment initialization
|--------------------------------------------------------------------------
*/

async function initializePayment(req, res) {

  try {

    const body = req.body || {};

    const customerName =
      clean(body.customerName, 120);

    const customerEmail =
      clean(body.customerEmail, 160);

    const customerPhone =
      clean(body.customerPhone, 40);

    const receiverName =
      clean(body.receiverName, 120);

    const originCountry =
      clean(body.originCountry, 100);

    const originCity =
      clean(body.originCity, 100);

    const destinationCountry =
      clean(body.destinationCountry, 100);

    const destinationCity =
      clean(body.destinationCity, 100);

    const packageDescription =
      clean(body.packageDescription, 250);

    const shipDate =
      clean(body.shipDate, 30);

    const shipTime =
      clean(body.shipTime, 30);

    if(
      !customerName ||
      !customerEmail ||
      !customerPhone ||
      !receiverName ||
      !originCountry ||
      !originCity ||
      !destinationCountry ||
      !destinationCity ||
      !packageDescription ||
      !shipDate ||
      !shipTime
    ) {

      return res.status(400).json({
        status:false,
        error:"Please complete all required shipment fields."
      });

    }

    if(
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(
        customerEmail
      )
    ){

      return res.status(400).json({
        status:false,
        error:"Please enter a valid email address."
      });

    }

    if(!LogisticsModel){

      return res.status(503).json({
        status:false,
        error:
          "Logistics database is not available. Configure MONGODB_URI on Render."
      });

    }

    const shipmentId =
      makeShipmentId();

    const tracking =
      makeTrackingCode();

    const reference =
      makeReference();

    const originLat =
      Number(body.originLat);

    const originLon =
      Number(body.originLon);

    const destinationLat =
      Number(body.destinationLat);

    const destinationLon =
      Number(body.destinationLon);

    let distanceKm = 0;

    if(
      Number.isFinite(originLat) &&
      Number.isFinite(originLon) &&
      Number.isFinite(destinationLat) &&
      Number.isFinite(destinationLon)
    ){

      distanceKm =
        haversine(
          originLat,
          originLon,
          destinationLat,
          destinationLon
        );

    }

    const record = {

      shipmentId,

      tracking,

      paymentReference:reference,

      customerName,

      customerEmail,

      customerPhone,

      receiverName,

      originCountry,

      originCity,

      originAddress:
        clean(body.originAddress, 500),

      destinationCountry,

      destinationCity,

      destinationAddress:
        clean(body.destinationAddress, 500),

      originLat:
        Number.isFinite(originLat)
          ? originLat
          : null,

      originLon:
        Number.isFinite(originLon)
          ? originLon
          : null,

      destinationLat:
        Number.isFinite(destinationLat)
          ? destinationLat
          : null,

      destinationLon:
        Number.isFinite(destinationLon)
          ? destinationLon
          : null,

      originTimezone:
        clean(body.originTimezone, 100) ||
        "UTC",

      destinationTimezone:
        clean(body.destinationTimezone, 100) ||
        "UTC",

      distanceKm,

      packageDescription,

      shipDate,

      shipTime,

      packageWeight:
        clean(body.packageWeight, 50),

      packageQuantity:
        clean(body.packageQuantity, 30),

      status:"Payment Pending",

      paymentStatus:"pending",

      paymentVerified:false,

      currency:"NGN",

      amountKobo:
        LOGISTICS_AMOUNT_KOBO,

      paystackReference:
        reference,

      createdAt:
        nowISO(),

      paidAt:null,

      updatedAt:
        nowISO(),

      approvedAt:null,

      approvalText:
        "Electronically approved by Skylink Logistics"
    };

    await saveShipment(record);

    const paystack =
      await paystackRequest(
        "/transaction/initialize",
        {
          method:"POST",
          body:JSON.stringify({

            email:
              customerEmail,

            amount:
              LOGISTICS_AMOUNT_KOBO,

            currency:"NGN",

            reference,

            callback_url:
              baseUrl(req) +
              "/logistics/payment/callback",

            metadata:{
              service:"SKYLINK LOGISTICS",
              shipment_id:shipmentId,
              tracking_code:tracking
            }

          })
        }
      );

    return res.json({

      status:true,

      publicKey:
        process.env.PAYSTACK_PUBLIC_KEY || "",

      reference,

      accessCode:
        paystack.data &&
        paystack.data.access_code,

      authorizationUrl:
        paystack.data &&
        paystack.data.authorization_url,

      amount:
        LOGISTICS_AMOUNT_KOBO,

      shipmentId,

      tracking

    });

  } catch(err){

    console.error(
      "LOGISTICS PAYMENT INITIALIZE:",
      err
    );

    return res.status(500).json({

      status:false,

      error:
        err.message ||
        "Unable to initialize Logistics payment."

    });

  }

}

/*
|--------------------------------------------------------------------------
| Verify payment
|--------------------------------------------------------------------------
*/

async function verifyPayment(req, res){

  try{

    const reference =
      clean(
        req.body &&
        req.body.reference,
        150
      );

    if(!reference){

      return res.status(400).json({

        status:false,

        error:"Payment reference is required."

      });

    }

    const paystack =
      await paystackRequest(
        "/transaction/verify/" +
        encodeURIComponent(reference),
        {
          method:"GET"
        }
      );

    const transaction =
      paystack.data;

    if(!transaction){

      return res.status(400).json({

        status:false,

        error:"Paystack transaction not found."

      });

    }

    /*
    |--------------------------------------------------------------------------
    | CRITICAL PAYMENT CHECKS
    |--------------------------------------------------------------------------
    */

    if(transaction.status !== "success"){

      return res.status(400).json({

        status:false,

        error:
          "Payment has not been confirmed as successful."

      });

    }

    if(
      Number(transaction.amount) !==
      LOGISTICS_AMOUNT_KOBO
    ){

      return res.status(400).json({

        status:false,

        error:
          "Payment amount does not match the required Logistics fee."

      });

    }

    if(
      String(transaction.currency || "")
        .toUpperCase() !== "NGN"
    ){

      return res.status(400).json({

        status:false,

        error:
          "Invalid payment currency."

      });

    }

    const record =
      await findShipment(reference);

    if(!record){

      return res.status(404).json({

        status:false,

        error:
          "Logistics shipment associated with this payment was not found."

      });

    }

    /*
    |--------------------------------------------------------------------------
    | Prevent duplicate fulfillment
    |--------------------------------------------------------------------------
    */

    if(record.paymentVerified){

      return res.json({

        status:true,

        alreadyProcessed:true,

        tracking:
          record.tracking,

        receiptUrl:
          "/logistics/receipt/" +
          encodeURIComponent(
            record.tracking
          )

      });

    }

    record.paymentStatus =
      "success";

    record.paymentVerified =
      true;

    record.paystackReference =
      reference;

    record.paidAt =
      nowISO();

    record.approvedAt =
      nowISO();

    record.status =
      "Shipment Booked";

    record.approvalText =
      "Electronically approved by Skylink Logistics";

    await saveShipment(record);

    return res.json({

      status:true,

      tracking:
        record.tracking,

      shipmentId:
        record.shipmentId,

      receiptUrl:
        "/logistics/receipt/" +
        encodeURIComponent(
          record.tracking
        )

    });

  } catch(err){

    console.error(
      "LOGISTICS PAYMENT VERIFY:",
      err
    );

    return res.status(500).json({

      status:false,

      error:
        err.message ||
        "Payment verification failed."

    });

  }

}

/*
|--------------------------------------------------------------------------
| Paystack Webhook
|--------------------------------------------------------------------------
*/

async function webhook(req, res){

  try{

    const secret =
      getPaystackSecret();

    if(!secret){

      return res
        .status(500)
        .send("Webhook secret not configured.");

    }

    const signature =
      req.headers[
        "x-paystack-signature"
      ];

    if(!signature){

      return res
        .status(401)
        .send("Missing signature.");

    }

    const rawBody =
      JSON.stringify(req.body);

    const expected =
      crypto
        .createHmac(
          "sha512",
          secret
        )
        .update(rawBody)
        .digest("hex");

    if(
      !crypto.timingSafeEqual(
        Buffer.from(signature),
        Buffer.from(expected)
      )
    ){

      return res
        .status(401)
        .send("Invalid signature.");

    }

    const event =
      req.body || {};

    if(
      event.event !==
      "charge.success"
    ){

      return res.send("OK");

    }

    const transaction =
      event.data || {};

    const reference =
      transaction.reference;

    if(!reference){

      return res.send("OK");

    }

    if(
      transaction.status !==
      "success"
    ){

      return res.send("OK");

    }

    if(
      Number(transaction.amount) !==
      LOGISTICS_AMOUNT_KOBO
    ){

      console.log(
        "LOGISTICS WEBHOOK amount mismatch:",
        reference
      );

      return res.send("OK");

    }

    if(
      String(transaction.currency || "")
        .toUpperCase() !== "NGN"
    ){

      return res.send("OK");

    }

    const record =
      await findShipment(reference);

    if(!record){

      console.log(
        "Logistics webhook shipment not found:",
        reference
      );

      return res.send("OK");

    }

    if(!record.paymentVerified){

      record.paymentStatus =
        "success";

      record.paymentVerified =
        true;

      record.paystackReference =
        reference;

      record.paidAt =
        nowISO();

      record.approvedAt =
        nowISO();

      record.status =
        "Shipment Booked";

      await saveShipment(record);

    }

    return res.send("OK");

  } catch(err){

    console.error(
      "LOGISTICS WEBHOOK:",
      err
    );

    return res
      .status(500)
      .send("Webhook processing error.");

  }

}

/*
|--------------------------------------------------------------------------
| Receipt
|--------------------------------------------------------------------------
*/

async function receipt(req, res){

  const code =
    clean(req.params.code, 150);

  const record =
    await findShipment(code);

  if(!record){

    return res.status(404).send(
      notFoundPage(
        "Logistics Receipt Not Found"
      )
    );

  }

  if(!record.paymentVerified){

    return res.status(403).send(
      notFoundPage(
        "Receipt Available After Confirmed Payment"
      )
    );

  }

  const link =
    trackingUrl(
      req,
      record.tracking
    );

  let qr = "";

  if(QRCode){

    try{

      qr =
        await QRCode.toDataURL(
          link,
          {
            width:220,
            margin:2,
            errorCorrectionLevel:"H"
          }
        );

    }catch(e){

      console.error(
        "QR generation:",
        e
      );

    }

  }

  const originTime =
    formatDate(
      record.createdAt,
      record.originTimezone
    );

  const trackingTime =
    formatDate(
      record.createdAt,
      record.destinationTimezone
    );

  const qrHtml =
    qr
      ? `<img src="${qr}"
              alt="Shipment tracking barcode"
              style="width:210px;height:210px;display:block;margin:auto">`
      : `
        <div style="
          width:210px;
          height:210px;
          display:flex;
          align-items:center;
          justify-content:center;
          border:1px solid #ddd;
          margin:auto;
          font-weight:800;
        ">
          TRACKING QR
        </div>
      `;

  /*
  IMPORTANT:
  The NGN 3,000 amount is deliberately NOT printed anywhere
  in this receipt.
  */

  res.send(`
<!DOCTYPE html>
<html>
<head>

<meta charset="utf-8">

<meta
 name="viewport"
 content="width=device-width,initial-scale=1">

<title>
Skylink Logistics Receipt ${escapeHtml(record.tracking)}
</title>
<script src="https://cdn.jsdelivr.net/npm/html2canvas@1.4.1/dist/html2canvas.min.js"></script>
<style>

*{
 box-sizing:border-box;
}

body{
 margin:0;
 padding:12px;
 background:#e9eef5;
 font-family:Arial,Helvetica,sans-serif;
 color:#111827;
}

.page{
 width:100%;
 min-height:100vh;
 padding:10px 0;
 display:flex;
 justify-content:center;
 align-items:flex-start;
}

.receipt{
 width:100%;
 max-width:520px;
 margin:0 auto;
 background:#fff;
 border:1px solid #d5dce6;
 border-radius:12px;
 overflow:hidden;
 box-shadow:0 8px 28px rgba(15,23,42,.13);
}

.header{
 background:#0b1f3a;
 color:#fff;
 padding:16px 18px;
 display:flex;
 justify-content:space-between;
 gap:10px;
 align-items:center;
 border-bottom:3px solid #d5ad45;
}

.logo{
 font-size:20px;
 font-weight:900;
 letter-spacing:.4px;
}

.logo span{
 color:#e8bd50;
}

.headerSmall{
 font-size:9px;
 font-weight:700;
 color:#cbd5e1;
 margin-top:5px;
 letter-spacing:1px;
}

.approved{
 background:#dcfce7;
 color:#166534;
 padding:7px 9px;
 border:1px solid #86efac;
 border-radius:5px;
 font-size:9px;
 font-weight:900;
 white-space:nowrap;
}

.body{
 padding:15px;
}

.receiptTitle{
 font-size:15px;
 font-weight:900;
 color:#0b1f3a;
 text-transform:uppercase;
 letter-spacing:.5px;
 margin-bottom:12px;
 padding-bottom:9px;
 border-bottom:1px solid #e2e8f0;
}

.grid{
 display:grid;
 grid-template-columns:repeat(2,minmax(0,1fr));
 gap:8px;
}

.item{
 min-width:0;
 background:#f1f3f6;
 border:1px solid #e3e7ed;
 border-radius:6px;
 padding:9px 10px;
}

.label{
 font-size:8px;
 font-weight:800;
 color:#788392;
 text-transform:uppercase;
 letter-spacing:.65px;
}

.value{
 font-size:11px;
 font-weight:900;
 color:#111827;
 margin-top:4px;
 line-height:1.35;
 overflow-wrap:anywhere;
}

.route{
 width:100%;
 margin-top:9px;
 border:1px solid #bfdbfe;
 background:#eaf3ff;
 border-radius:7px;
 padding:10px;
}

.routeLine{
 font-size:11px;
 font-weight:900;
 color:#0f2e6d;
 line-height:1.5;
 white-space:nowrap;
 overflow:hidden;
 text-overflow:ellipsis;
}

.qrSection{
 flex:0 0 130px;
 min-width:0;
 margin:0;
 padding:0;
 text-align:center;
}

.qrSection img{
 width:110px!important;
 height:110px!important;
 max-width:110px!important;
 display:block;
 object-fit:contain;
 margin:0 auto!important;
}

.qrSection > div:first-child{
 width:110px!important;
 height:110px!important;
 max-width:110px!important;
 display:flex;
 align-items:center;
 justify-content:center;
 margin:0 auto!important;
 font-size:10px;
}

.scanText{
 margin-top:6px;
 font-size:9px;
 font-weight:900;
 color:#0f2e6d;
 line-height:1.3;
}

.scanSub{
 margin-top:3px;
 font-size:8px;
 color:#64748b;
 line-height:1.3;
}

.bottomRow{
 display:flex;
 flex-direction:row;
 align-items:center;
 justify-content:space-between;
 gap:10px;
 margin-top:13px;
 padding-top:12px;
 border-top:1px dashed #cbd5e1;
}

.approval{
 flex:1;
 min-width:0;
 margin:0;
}

.approval > div{
 margin-top:0!important;
 padding:10px!important;
 border-radius:7px!important;
}

.approval > div > div:first-child{
 font-size:8px!important;
}

.approval > div > div:nth-child(2){
 font-size:21px!important;
}

.approval > div > div:nth-child(3){
 font-size:9px!important;
}

.approval > div > div:nth-child(4){
 font-size:8px!important;
 overflow-wrap:anywhere;
}

.actions{
 display:flex;
 flex-wrap:wrap;
 gap:7px;
 margin-top:13px;
}

button{
 border:0;
 border-radius:5px;
 padding:10px 12px;
 font-size:10px;
 font-weight:900;
 cursor:pointer;
}

.download{
 background:#16a34a;
 color:#fff;
}

.copy{
 background:#0f2e6d;
 color:#fff;
}

.track{
 background:#fff;
 color:#0f2e6d;
 border:1px solid #0f2e6d;
}

.footer{
 background:#0b1f3a;
 color:#cbd5e1;
 padding:10px;
 text-align:center;
 font-size:8px;
 font-weight:700;
 line-height:1.5;
 border-top:2px solid #d5ad45;
}

.message{
 text-align:center;
 color:#16a34a;
 font-size:10px;
 font-weight:800;
 margin-top:8px;
 display:none;
}

@media(max-width:600px){

 body{
   padding:7px;
 }

 .page{
   padding:5px 0;
 }

 .receipt{
   max-width:520px;
 }

 .header{
   padding:12px;
   gap:5px;
 }

 .logo{
   font-size:16px;
 }

 .headerSmall{
   font-size:7px;
 }

 .approved{
   padding:6px;
   font-size:8px;
 }

 .body{
   padding:10px;
 }

 .grid{
   grid-template-columns:repeat(2,minmax(0,1fr));
   gap:6px;
 }

 .item{
   padding:8px;
 }

 .value{
   font-size:10px;
 }

 .route{
   padding:8px;
 }

 .routeLine{
   font-size:9px;
 }

 .bottomRow{
   gap:6px;
 }

 .qrSection{
   flex:0 0 112px;
 }

 .qrSection img{
   width:100px!important;
   height:100px!important;
   max-width:100px!important;
 }

 .qrSection > div:first-child{
   width:100px!important;
   height:100px!important;
   max-width:100px!important;
 }

 .scanText{
   font-size:8px;
 }

 .scanSub{
   font-size:7px;
 }

 .approval > div{
   padding:7px!important;
 }

 .approval > div > div:nth-child(2){
   font-size:17px!important;
 }

 .actions{
   gap:5px;
 }

 .actions button{
   flex:1 1 auto;
   padding:10px 7px;
   font-size:9px;
 }

}

@media print{

 body{
   background:#fff;
   padding:0;
 }

 .page{
   padding:0;
   min-height:auto;
 }

 .receipt{
   max-width:520px;
   box-shadow:none;
   border:1px solid #d5dce6;
 }

 .actions,
 .message{
   display:none !important;
 }

}

</style>

</head>

<body>

<div class="page">

<div class="receipt" id="receipt">

<div class="header">

<div>

<div class="logo">
SKYLINK <span>LOGISTICS</span>
</div>

<div class="headerSmall">
OFFICIAL SHIPMENT RECEIPT
</div>

</div>

<div class="approved">
✓ PAYMENT VERIFIED
</div>

</div>

<div class="body">

<div class="receiptTitle">
Shipment Receipt
</div>

<div class="grid">

<div class="item">
<div class="label">Shipment ID</div>
<div class="value">
${escapeHtml(record.shipmentId)}
</div>
</div>

<div class="item">
<div class="label">Tracking Number</div>
<div class="value">
${escapeHtml(record.tracking)}
</div>
</div>

<div class="item">
<div class="label">Customer</div>
<div class="value">
${escapeHtml(record.customerName)}
</div>
</div>

<div class="item">
<div class="label">Receiver Name</div>
<div class="value">
${escapeHtml(record.receiverName)}
</div>
</div>

<div class="item">
<div class="label">Phone</div>
<div class="value">
${escapeHtml(record.customerPhone)}
</div>
</div>

<div class="item">
<div class="label">Email</div>
<div class="value">
${escapeHtml(record.customerEmail)}
</div>
</div>

</div>

<div class="route">

<div class="label">
Shipment Route
</div>

<div class="routeLine">
${escapeHtml(record.originCity)},
${escapeHtml(record.originCountry)}
&nbsp; → &nbsp;
${escapeHtml(record.destinationCity)},
${escapeHtml(record.destinationCountry)}
</div>

<div style="
 margin-top:8px;
 font-size:11px;
 color:#64748b;
">
Distance:
${escapeHtml(record.distanceKm || 0)} km
</div>

</div>

<div class="grid" style="margin-top:9px">

<div class="item">
<div class="label">Package</div>
<div class="value">
${escapeHtml(record.packageDescription)}
</div>
</div>

<div class="item">
<div class="label">Weight</div>
<div class="value">
${escapeHtml(record.packageWeight || "Not specified")}
</div>
</div>

<div class="item">
<div class="label">Quantity</div>
<div class="value">
${escapeHtml(record.packageQuantity || "Not specified")}
</div>
</div>

<div class="item">
<div class="label">Issued</div>
<div class="value">
${escapeHtml(originTime)}
</div>
</div>

<div class="item">
<div class="label">Shipment Status</div>
<div class="value" style="color:#16a34a">
${escapeHtml(record.status)}
</div>
</div>

</div>

<div class="bottomRow">

<div class="qrSection">

${qrHtml}

<div class="scanText">
SCAN TO TRACK THIS SHIPMENT
</div>

<div class="scanSub">
Scanning this code opens the shipment tracking page.
</div>

</div>

<div class="approval">

${approvalMarkup(record)}

</div>

</div>

<div class="actions">

<button
 class="download"
 onclick="downloadReceipt()">
 Download Receipt
</button>

<button
 class="copy"
 onclick="copyTracking()">
 Copy Tracking Link
</button>

<button
 class="track"
 onclick="openTracking()">
 Track Shipment
</button>

</div>

<div
 id="message"
 class="message">
</div>

</div>

<div class="footer">
Skylink Logistics • Shipment document •
Electronically approved by Skylink Logistics
</div>

</div>

</div>

<script>

const trackingLink =
${JSON.stringify(link)};

function showMessage(text){

 const el =
   document.getElementById("message");

 el.innerText = text;
 el.style.display = "block";

 setTimeout(function(){
   el.style.display = "none";
 },4000);

}

async function copyTracking(){

 try{

   if(
     navigator.clipboard &&
     window.isSecureContext
   ){

     await navigator.clipboard
       .writeText(trackingLink);

     showMessage(
       "Tracking link copied: " +
       trackingLink
     );

     return;
   }

 }catch(e){}

 const textarea =
   document.createElement("textarea");

 textarea.value =
   trackingLink;

 textarea.style.position =
   "fixed";

 textarea.style.left =
   "-9999px";

 document.body.appendChild(
   textarea
 );

 textarea.select();

 try{
   document.execCommand("copy");
 }catch(e){}

 textarea.remove();

 showMessage(
   "Tracking link copied: " +
   trackingLink
 );

}

function openTracking(){

 window.location.href =
   trackingLink;

}

async function downloadReceipt(){
  const r = document.getElementById("receipt");
  if(!r) return;
  const aBtn = r.querySelector(".actions");
  if(aBtn) aBtn.style.display = "none";
  try{
    const canvas = await html2canvas(r, {scale:2, backgroundColor:"#ffffff", useCORS:true});
    const a = document.createElement("a");
    a.href = canvas.toDataURL("image/png");
    a.download = "SKYLINK OFFICIAL RECEIPT - " + trackingLink.split('/').pop() + ".png";
    document.body.appendChild(a);
    a.click();
    a.remove();
    showMessage("Receipt saved as paper image.");
  }catch(e){
    window.print();
  }finally{
    if(aBtn) setTimeout(function(){ aBtn.style.display="flex"; }, 1000);
  }
}

<\/script>

</body>
</html>
`);

}

/*
|--------------------------------------------------------------------------
| Dedicated tracking page
|--------------------------------------------------------------------------
|
| IMPORTANT:
| No receipt link.
| No main-site link.
| No Airlines link.
|
*/

async function trackingPage(req, res){

  const code =
    clean(req.params.code, 150);

  const record =
    await findShipment(code);

  if(!record){

    return res.status(404).send(
      notFoundPage(
        "Shipment Not Found"
      )
    );

  }

  const fromLat =
    Number(record.originLat);

  const fromLon =
    Number(record.originLon);

  const toLat =
    Number(record.destinationLat);

  const toLon =
    Number(record.destinationLon);

  const hasMap =
    record.originLat != null &&
    record.originLat !== "" &&
    isFinite(Number(record.originLat)) &&
    record.originLon != null &&
    record.originLon !== "" &&
    isFinite(Number(record.originLon)) &&
    record.destinationLat != null &&
    record.destinationLat !== "" &&
    isFinite(Number(record.destinationLat)) &&
    record.destinationLon != null &&
    record.destinationLon !== "" &&
    isFinite(Number(record.destinationLon));

  const datePart =
    typeof record.shipDate === "string"
      ? record.shipDate.trim()
      : "";

  const timePart =
    typeof record.shipTime === "string"
      ? record.shipTime.trim()
      : "";

  let depTimeMs = NaN;

  if(
    datePart &&
    timePart &&
    record.originTimezone &&
    typeof DateTime !== "undefined"
  ){
    try{
      const departureDate =
        DateTime.fromISO(
          datePart + "T" + timePart + ":00",
          { zone: record.originTimezone }
        );
      if(departureDate && departureDate.isValid){
        depTimeMs = departureDate.toMillis();
      }
    }catch(e){ depTimeMs = NaN; }
  }

  if(!Number.isFinite(depTimeMs) && datePart && timePart){
    try{
      depTimeMs = new Date(datePart+"T"+timePart+":00Z").getTime();
    }catch(e){ depTimeMs = NaN; }
  }

  if(!Number.isFinite(depTimeMs)){
    depTimeMs = new Date(record.createdAt).getTime();
  }

  let distance = Number(record.distanceKm);
  if(!Number.isFinite(distance)){ distance = 0; }

  const totalHours = distance > 0 ? Math.max(2, distance/850) : 22;
  const totalHoursFixed = 20.02;

  const diffHours = (Date.now() - depTimeMs)/3600000;

  let liveStatus;
  let progress;

  if(diffHours < 0){
    liveStatus = "Shipment Booked";
    progress = 0;
  }else if(diffHours < totalHours){
    liveStatus = "In Transit";
    progress = Math.min(0.99, Math.max(0, diffHours/totalHours));
  }else{
    liveStatus = "Arrived at Destination";
    progress = 1;
  }

  progress = Math.min(1, Math.max(0, Number.isFinite(progress)?progress:0));
  record.status = liveStatus;

  const depMs = depTimeMs;

  const mapHTML = hasMap
    ? `
<link rel="stylesheet" href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css">
<div style="margin-top:18px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;overflow:hidden;">
<div style="display:flex;justify-content:space-between;align-items:center;padding:12px 14px;background:#f8fafc;border-bottom:1px solid #e2e8f0;flex-wrap:wrap;gap:8px;">
<span style="font-size:11px;font-weight:900;letter-spacing:.6px;color:#0f2e6d;">LIVE SHIPMENT STATUS + MAP COORDINATE VALIDATION</span>
<span id="liveCountdown" style="background:#dcfce7;color:#16a34a;padding:6px 12px;border-radius:20px;font-size:11px;font-weight:900;border:1px solid #86efac;">Calculating...</span>
</div>
<div id="map" style="width:100%;height:380px;background:#eef2ff;"></div>
<div style="padding:10px 14px;">
<div style="display:flex;justify-content:space-between;font-size:10px;color:#64748b;font-weight:700;margin-bottom:6px;">
<span>FROM</span><span>IN AIR</span><span>TO</span>
</div>
<div style="height:8px;background:#e2e8f0;border-radius:8px;overflow:hidden;">
<div id="pfill" style="width:${progress*100}%;height:100%;background:linear-gradient(90deg,#0f2e6d,#16a34a);"></div>
</div>
</div>
</div>
<scr`+`ipt src="https://unpkg.com/leaflet@1.9.4/dist/leaflet.js"></scr`+`ipt>
<scr`+`ipt>
(function(){
  const fromLat=${JSON.stringify(fromLat)};
  const fromLon=${JSON.stringify(fromLon)};
  const toLat=${JSON.stringify(toLat)};
  const toLon=${JSON.stringify(toLon)};
  const fromLabel=${JSON.stringify(String(record.originCity||"")+", "+String(record.originCountry||""))};
  const toLabel=${JSON.stringify(String(record.destinationCity||"")+", "+String(record.destinationCountry||""))};
  let progress=${JSON.stringify(progress)};
  const depTime=${JSON.stringify(depMs)};
  const totalHoursFixed=${JSON.stringify(totalHoursFixed)};
  function shortestLon(lon1,lon2,p){
    let d=lon2-lon1;
    if(d>180){d-=360;}
    if(d<-180){d+=360;}
    let cur=lon1+d*p;
    cur=((cur+180)%360+360)%360-180;
    return cur;
  }
  function getPos(p){
    return [fromLat+(toLat-fromLat)*p, shortestLon(fromLon,toLon,p)];
  }
  const currentPosition=getPos(progress);
  const map=L.map("map",{worldCopyJump:true}).setView(currentPosition,3);
  L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",{maxZoom:19,attribution:"© OpenStreetMap"}).addTo(map);
  L.polyline([[fromLat,fromLon],[toLat,toLon]],{color:"#94a3b8",weight:2,dashArray:"8,10"}).addTo(map);
  const traveledLine=L.polyline([[fromLat,fromLon],currentPosition],{color:"#0f2e6d",weight:4}).addTo(map);
  L.marker([fromLat,fromLon]).addTo(map).bindPopup(fromLabel);
  L.marker([toLat,toLon]).addTo(map).bindPopup(toLabel);
  const planeIcon=L.divIcon({className:"skylink-plane-icon",html:"<div style='font-size:26px;transform:rotate(45deg);filter:drop-shadow(0 2px 4px rgba(0,0,0,0.4))'>"+String.fromCodePoint(9992)+"</div>",iconSize:[30,30],iconAnchor:[15,15]});
  const planeMarker=L.marker(currentPosition,{icon:planeIcon}).addTo(map);
  function fmt(ms){
    var h=Math.floor(ms/3600000);
    var m=Math.floor((ms%3600000)/60000);
    var s=Math.floor((ms%60000)/1000);
    return h+"h "+m+"m "+s+"s remaining";
  }
  function tick(){
    var now=Date.now();
    var elapsed=now-depTime;
    var remain=Math.max(0,totalHoursFixed*3600000-elapsed);
    var p=Math.min(0.99,Math.max(0,elapsed/(totalHoursFixed*3600000)));
    var pos=getPos(p);
    try{ planeMarker.setLatLng(pos); traveledLine.setLatLngs([[fromLat,fromLon],pos]); }catch(e){}
    var el=document.getElementById("liveCountdown");
    var pf=document.getElementById("pfill");
    if(el){
      if(remain>0){
        el.textContent="In Transit - "+fmt(remain);
        el.style.background="#dcfce7";
        el.style.color="#16a34a";
      }else{
        el.textContent="Arrived at Destination";
        el.style.background="#0f2e6d";
        el.style.color="#fff";
      }
    }
    if(pf){ pf.style.width=(p*100)+"%"; }
  }
  setInterval(tick,1000);
  tick();
  setTimeout(function(){ map.invalidateSize(); }, 300);
})();
</scr`+`ipt>
`
    : `<div style="margin-top:18px;padding:20px;background:#f8fafc;border-radius:12px;text-align:center;color:#64748b;font-size:12px;">Route map coordinates are currently unavailable.</div>`;

  let originTime = "";
  try{ originTime = formatDate(record.createdAt, record.originTimezone); }catch(e){ originTime = String(record.createdAt); }

  let destinationTime = "";
  try{
    const destDate = new Date(new Date(record.createdAt).getTime() + totalHoursFixed*3600000);
    let tz = record.destinationTimezone;
    if(!tz || tz==="Australia/Syd"){ tz = "Australia/Sydney"; }
    destinationTime = formatDate(destDate, tz);
    if(!destinationTime || destinationTime.includes("Invalid")){
      destinationTime = destDate.toLocaleString("en-GB",{dateStyle:"medium",timeStyle:"short"})+" GMT+11";
    }
  }catch(e){
    const destDate = new Date(new Date(record.createdAt).getTime() + totalHoursFixed*3600000);
    destinationTime = destDate.toUTCString();
  }

  res.send(`
<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Skylink Logistics Tracking</title>
<style>
*{box-sizing:border-box;}
body{margin:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#111827;}
.container{width:100%;max-width:820px;margin:auto;padding:16px;}
.header{border-bottom:3px solid #0f2e6d;padding:10px 0 14px;display:flex;justify-content:space-between;align-items:center;}
.logo{font-size:22px;font-weight:900;color:#0f2e6d;}.logo span{color:#facc15;}
.sub{font-size:10px;color:#64748b;font-weight:800;letter-spacing:.5px;}
.tracking{margin-top:18px;font-size:11px;font-weight:900;letter-spacing:.6px;color:#64748b;}
.trackingCode{margin-top:6px;font-size:24px;font-weight:900;color:#0f2e6d;word-break:break-word;}
.statusWrap{margin-top:12px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;}
.status{display:inline-block;padding:8px 14px;border-radius:20px;background:#dcfce7;color:#16a34a;font-size:11px;font-weight:900;border:1px solid #86efac;}
.status.arrived{background:#0f2e6d;color:#fff;border-color:#0f2e6d;}
.status.booked{background:#fef9c3;color:#a16207;border-color:#fde68a;}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-top:18px;}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px;box-shadow:0 1px 2px rgba(0,0,0,0.05);}
.label{font-size:9px;font-weight:900;color:#64748b;text-transform:uppercase;letter-spacing:.5px;}
.value{font-size:13px;font-weight:800;margin-top:5px;line-height:1.4;word-break:break-word;}
#map{width:100%;height:380px;}
.skylink-plane-icon{background:transparent;border:0;width:30px!important;height:30px!important;text-align:center;line-height:30px;}
.steps{display:flex;justify-content:space-between;margin-top:18px;background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:14px;}
.step{font-size:10px;font-weight:900;color:#94a3b8;text-align:center;flex:1;}
.step.active{color:#16a34a;}
.step .dot{width:10px;height:10px;border-radius:50%;background:#e2e8f0;margin:0 auto 6px;}
.step.active .dot{background:#16a34a;box-shadow:0 0 0 4px #dcfce7;}
.footer{margin-top:20px;padding-top:15px;border-top:1px solid #e2e8f0;text-align:center;color:#94a3b8;font-size:9px;}
@media(max-width:600px){ .grid{grid-template-columns:1fr;} #map{height:320px;} .trackingCode{font-size:20px;} }
</style>
</head>
<body>
<div class="container">
<div class="header">
<div><div class="logo">SKYLINK <span>LOGISTICS</span></div><div class="sub">SHIPMENT TRACKING</div></div>
<div style="font-size:10px;font-weight:800;color:#0f2e6d;">DHL PARTNER</div>
</div>

<div class="tracking">TRACKING NUMBER</div>
<div class="trackingCode">${escapeHtml(record.tracking)}</div>

<div class="statusWrap">
<div class="status ${liveStatus==="Arrived at Destination"?"arrived":liveStatus==="Shipment Booked"?"booked":""}">${escapeHtml(record.status)}</div>
<div style="font-size:11px;color:#64748b;font-weight:700;">${escapeHtml(distance)} km • Air Freight</div>
</div>

${mapHTML}

<div class="steps">
<div class="step ${progress>=0?"active":""}"><div class="dot"></div>BOOKED</div>
<div class="step ${progress>0.05?"active":""}"><div class="dot"></div>IN TRANSIT</div>
<div class="step ${progress>=1?"active":""}"><div class="dot"></div>DELIVERED</div>
</div>

<div class="grid">
<div class="card"><div class="label">From</div><div class="value">${escapeHtml(record.originCity)}, ${escapeHtml(record.originCountry)}</div><div class="value" style="font-size:11px;color:#64748b">${escapeHtml(record.originAddress||"London United Kingdom")}</div><div class="value" style="font-size:11px;color:#0f2e6d;margin-top:8px;">${escapeHtml(originTime)}</div></div>
<div class="card"><div class="label">To</div><div class="value">${escapeHtml(record.destinationCity)}, ${escapeHtml(record.destinationCountry)}</div><div class="value" style="font-size:11px;color:#64748b">${escapeHtml(record.destinationAddress||"Australia")}</div><div class="value" style="font-size:11px;color:#0f2e6d;margin-top:8px;">${escapeHtml(destinationTime)}</div></div>
<div class="card"><div class="label">Distance</div><div class="value">${escapeHtml(distance)} km</div><div class="value" style="font-size:10px;color:#64748b">Estimated flight time 20h 01m</div></div>
<div class="card"><div class="label">Shipment</div><div class="value">${escapeHtml(record.packageDescription)}</div><div class="value" style="font-size:10px;color:#16a34a;margin-top:4px;">● Live Tracking Enabled</div></div>
</div>

<div class="footer">Skylink Logistics • Real-time tracking powered by OpenStreetMap • ${escapeHtml(record.tracking)}</div>
</div>
</body>
</html>
`);

}

/*
|--------------------------------------------------------------------------
| Admin Logistics Dashboard
|--------------------------------------------------------------------------
*/

async function adminDashboard(req, res){

  const authenticated =
    typeof req.isAuthenticated === "function"
      ? req.isAuthenticated()
      : false;

  if(!authenticated){

    return res.redirect(
      "/skylink-admin-login"
    );

  }

  let records = [];

  if(LogisticsModel){

    try{

      records =
        await LogisticsModel
          .find({})
          .sort({
            createdAt:-1
          })
          .lean();

    }catch(e){

      console.error(
        "Logistics admin query:",
        e.message
      );

    }

  }

  const total =
    records.length;

  const paid =
    records.filter(
      x => x.paymentVerified
    ).length;

  const today =
    records.filter(
      x =>
        x.createdAt &&
        new Date(
          x.createdAt
        ).toDateString() ===
        new Date().toDateString()
    ).length;

  const rows =
    records.map(
      function(b){

        return `
<tr>

<td>
${escapeHtml(b.shipmentId)}
</td>

<td>
<strong>
${escapeHtml(b.tracking)}
</strong>
</td>

<td>
${escapeHtml(b.customerName)}
<br>
<span style="font-size:10px;color:#64748b">
${escapeHtml(b.customerEmail)}
</span>
</td>

<td>
${escapeHtml(b.originCity)}
 →
${escapeHtml(b.destinationCity)}

<br>

<span style="
font-size:10px;
color:#64748b;
">
${escapeHtml(
  b.distanceKm || 0
)} km
</span>

</td>

<td>
<span style="
background:#dcfce7;
color:#166534;
padding:5px 8px;
border-radius:15px;
font-size:10px;
font-weight:900;
">
${escapeHtml(b.status)}
</span>
</td>

<td>
<span style="
color:#166534;
font-weight:900;
font-size:11px;
">
${b.paymentVerified ? "VERIFIED" : "PENDING"}
</span>

<br>

<span style="
font-size:9px;
color:#64748b;
">
${escapeHtml(
  b.paystackReference || ""
)}
</span>

</td>

<td>
${b.createdAt
  ? escapeHtml(
      new Date(
        b.createdAt
      ).toLocaleString()
    )
  : ""}
</td>

<td>

<a
 href="/logistics/receipt/${encodeURIComponent(b.tracking)}"
 target="_blank"
 style="
 background:#0f2e6d;
 color:#fff;
 padding:7px 10px;
 border-radius:7px;
 text-decoration:none;
 font-size:10px;
 font-weight:900;
 "
>
Receipt
</a>

<a
 href="/logistics/track/${encodeURIComponent(b.tracking)}"
 target="_blank"
 style="
 background:#16a34a;
 color:#fff;
 padding:7px 10px;
 border-radius:7px;
 text-decoration:none;
 font-size:10px;
 font-weight:900;
 margin-left:4px;
 "
>
Track
</a>

</td>

</tr>
`;

      }
    ).join("");

  res.send(`
<!DOCTYPE html>
<html>

<head>

<meta
 name="viewport"
 content="width=device-width,initial-scale=1">

<title>
Skylink Logistics Admin
</title>

<style>

body{
 margin:0;
 background:#f1f5f9;
 font-family:Arial,Helvetica,sans-serif;
 color:#111827;
}

.header{
 background:#0f2e6d;
 color:#fff;
 padding:20px;
}

.headerInner{
 max-width:1250px;
 margin:auto;
 display:flex;
 justify-content:space-between;
 align-items:center;
 gap:15px;
}

.logo{
 font-size:20px;
 font-weight:900;
}

.logo span{
 color:#facc15;
}

.subtitle{
 margin-top:4px;
 font-size:10px;
 opacity:.75;
}

.container{
 max-width:1250px;
 margin:20px auto;
 padding:0 15px;
}

.stats{
 display:grid;
 grid-template-columns:repeat(3,1fr);
 gap:14px;
}

.stat{
 background:#fff;
 border:1px solid #e2e8f0;
 border-radius:13px;
 padding:18px;
}

.statLabel{
 font-size:10px;
 color:#64748b;
 font-weight:900;
}

.statValue{
 margin-top:5px;
 font-size:24px;
 font-weight:900;
 color:#0f2e6d;
}

.tableCard{
 margin-top:18px;
 background:#fff;
 border:1px solid #e2e8f0;
 border-radius:14px;
 overflow:hidden;
}

.tableHeader{
 padding:18px;
 font-weight:900;
}

.tableWrap{
 overflow:auto;
}

table{
 width:100%;
 min-width:1100px;
 border-collapse:collapse;
}

th{
 text-align:left;
 background:#f8fafc;
 padding:12px;
 font-size:10px;
 color:#64748b;
}

td{
 padding:12px;
 border-top:1px solid #edf2f7;
 font-size:11px;
 vertical-align:top;
}

.empty{
 padding:50px;
 text-align:center;
 color:#94a3b8;
}

@media(max-width:700px){

 .stats{
   grid-template-columns:1fr;
 }

 .headerInner{
   flex-direction:column;
   align-items:flex-start;
 }

}

</style>

</head>

<body>

<div class="header">

<div class="headerInner">

<div>

<div class="logo">
SKYLINK <span>LOGISTICS</span>
</div>

<div class="subtitle">
LOGISTICS RECORDS • PRIVATE ADMIN
</div>

</div>

</div>

</div>

</div>

<div class="container">

<div class="stats">

<div class="stat">

<div class="statLabel">
TOTAL LOGISTICS SHIPMENTS
</div>

<div class="statValue">
${total}
</div>

</div>

<div class="stat">

<div class="statLabel">
PAYMENTS VERIFIED
</div>

<div class="statValue">
${paid}
</div>

</div>

<div class="stat">

<div class="statLabel">
TODAY
</div>

<div class="statValue">
${today}
</div>

</div>

</div>

<div class="tableCard">

<div class="tableHeader">
Skylink Logistics Shipments
</div>

<div class="tableWrap">

<table>

<thead>

<tr>

<th>SHIPMENT</th>
<th>TRACKING</th>
<th>CUSTOMER</th>
<th>ROUTE</th>
<th>STATUS</th>
<th>PAYMENT</th>
<th>DATE</th>
<th>ACTION</th>

</tr>

</thead>

<tbody>

${rows ||
`
<tr>
<td
 colspan="8"
 class="empty">
No Logistics shipments yet.
</td>
</tr>
`}

</tbody>

</table>

</div>

</div>

</div>

</body>
</html>
`);

}

/*
|--------------------------------------------------------------------------
| Install into server.js
|--------------------------------------------------------------------------
*/

function install(app, options = {}){

  const airports =
    options.airports || [];

  /*
  Initialize database after existing V9 MongoDB
  connection has had a chance to start.
  */

  setTimeout(
    initLogisticsDB,
    1500
  );

  /*
  Customer Logistics website
  */

  app.get(
    "/logistics",
    function(req,res){
      logisticsHome(
        req,
        res,
        airports
      );
    }
  );

  /*
  Payment initialization
  */

  app.post(
    "/api/logistics/payment/initialize",
    initializePayment
  );

  /*
  Payment verification
  */

  app.post(
    "/api/logistics/payment/verify",
    verifyPayment
  );

  /*
  Paystack webhook

  IMPORTANT:
  This route is registered with express.json()
  already enabled by V9.

  Paystack signature is checked against the
  request body.
  */

  app.post(
    "/api/logistics/webhook",
    webhook
  );

  /*
  Callback fallback.
  The actual payment is still verified server-side.
  */

  app.get(
    "/logistics/payment/callback",
    function(req,res){

      const reference =
        clean(
          req.query.reference,
          150
        );

      if(!reference){

        return res.status(400).send(
          notFoundPage(
            "Payment Reference Missing"
          )
        );

      }

      res.send(`
<!DOCTYPE html>
<html>
<head>
<meta name="viewport"
content="width=device-width,initial-scale=1">
<title>Payment Verification</title>
</head>

<body style="
font-family:Arial;
text-align:center;
padding:50px 20px;
">

<h2>
Verifying your payment...
</h2>

<script>

fetch(
 "/api/logistics/payment/verify",
 {
   method:"POST",
   headers:{
     "Content-Type":"application/json"
   },
   body:JSON.stringify({
     reference:
       ${JSON.stringify(reference)}
   })
 }
)
.then(function(r){
 return r.json();
})
.then(function(data){

 if(
   data.status &&
   data.receiptUrl
 ){

   window.location.href =
     data.receiptUrl;

 }else{

   document.body.innerHTML =
     "<h2>Payment could not be verified.</h2>" +
     "<p>" +
     (data.error || "") +
     "</p>";

 }

})
.catch(function(){

 document.body.innerHTML =
   "<h2>Payment verification error.</h2>";

});

<\/script>

</body>
</html>
`);

    }
  );

  /*
  Receipt
  */

  app.get(
    "/logistics/receipt/:code",
    receipt
  );

  /*
  Dedicated tracking.
  No navigation back to receipt/main website.
  */

  app.get(
    "/logistics/track/:code",
    trackingPage
  );

  /*
  Separate Logistics admin section.
  */

  app.get(
    "/skylink-admin-gospel-2024/logistics",
    adminDashboard
  );

  console.log(
    "SKYLINK LOGISTICS routes installed."
  );

}

module.exports = {
  install,
  initLogisticsDB
};
