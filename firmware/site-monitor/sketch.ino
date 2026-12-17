// Site power monitor: ESP32 firmware
//
// Measures the base station's DC power system and publishes one reading per
// SAMPLE_MS over MQTT, using the same field names as the NetEco export
// (docs/neteco-data-spec.md), so the backend treats both sources the same way.
//
// While the backhaul link is down, readings are kept in a ring buffer and sent,
// oldest first and marked "buffered", when the link returns (store and forward).
//
// The monitor never switches site power. LLVD and BLVD are done by the
// rectifier controller; here they are read (in the simulation, inferred from
// the busbar voltage) and reported.
//
// Wokwi simulation inputs (see diagram.json):
//   POT "Busbar voltage"  GPIO34  0-3.3 V maps to 40-56 V  (real build: INA228 bus voltage)
//   POT "Load current"    GPIO35  0-3.3 V maps to 0-60 A   (real build: shunt + INA228, or Hall sensor)
//   DHT22                 GPIO15  room temperature and humidity
//   Switch "Mains"        GPIO27  LOW = mains present       (real build: controller AC-fail dry contact)
//   Switch "Link"         GPIO26  LOW = backhaul link up    (simulates losing the network)
//   Both switches start in the LOW position, so the simulation starts normal:
//   click a switch once to cut mains or the link, click again to restore it.
// Outputs:
//   LED green GPIO18 normal, LED yellow GPIO19 on battery, LED red GPIO5 critical
//   Relay GPIO23: alarm dry contact, closes when critical
//   LCD 1602 (I2C, SDA 21, SCL 22): voltage, current, backup estimate

#include <WiFi.h>
#include <PubSubClient.h>
#include <DHTesp.h>
#include <LiquidCrystal_I2C.h>
#include <time.h>

// ---------------- configuration ----------------
const char* WIFI_SSID = "Wokwi-GUEST";
const char* WIFI_PASS = "";
const char* MQTT_HOST = "broker.hivemq.com";   // public test broker: simulation only
const uint16_t MQTT_PORT = 1883;
const char* TOPIC_PREFIX = "aau-bts";
const char* SITE_ID = "AAU-WOKWI-01";          // change to your own id: anyone can read a public broker

const char* CHEMISTRY = "VRLA";
const float RATED_AH = 200.0;
const float BBUV_V = 48.2;
const float LLVD_V = 46.5;
const float BLVD_V = 44.5;
const float SOC_AT_LLVD = 0.20;                // nominal, VRLA (LFP: 0.05)

const uint32_t SAMPLE_MS = 2000;               // simulation; a real site would use 10 s
const int BUFFER_SIZE = 600;                   // readings kept while the link is down
const int FLUSH_PER_LOOP = 20;                 // buffered readings sent per loop pass

// ---------------- pins ----------------
const int PIN_V = 34, PIN_I = 35, PIN_DHT = 15, PIN_MAINS = 27, PIN_LINK = 26;
const int PIN_LED_OK = 18, PIN_LED_BATT = 19, PIN_LED_CRIT = 5, PIN_RELAY = 23;

// ---------------- state ----------------
struct Reading {
  uint32_t ts;
  uint32_t seq;
  float v, battI, load, pct, roomT, hum;
  uint16_t discharges;
  bool mains, llvd, blvd;
};

Reading ring[BUFFER_SIZE];
int ringHead = 0, ringCount = 0;
uint32_t dropped = 0;

WiFiClient net;
PubSubClient mqtt(net);
DHTesp dht;
LiquidCrystal_I2C lcd(0x27, 16, 2);

uint32_t seq = 0;
uint32_t lastSample = 0;
float ahOut = 0;            // coulomb counter against rated capacity, like a BMS
bool llvdOpen = false, blvdOpen = false, wasMainsOn = true;
uint16_t discharges = 0;
char topic[64];

// ---------------- helpers ----------------
float readScaled(int pin, float lo, float hi) {
  // Average a few samples; the ESP32 ADC is noisy
  uint32_t sum = 0;
  for (int i = 0; i < 8; i++) sum += analogRead(pin);
  return lo + (hi - lo) * (sum / 8.0f) / 4095.0f;
}

void ringPush(const Reading& r) {
  int idx = (ringHead + ringCount) % BUFFER_SIZE;
  if (ringCount == BUFFER_SIZE) {            // full: overwrite the oldest
    ringHead = (ringHead + 1) % BUFFER_SIZE;
    dropped++;
  } else {
    ringCount++;
  }
  ring[idx] = r;
}

// JSON has no NaN: a failed sensor read is sent as null
const char* jnum(char* buf, size_t n, float v, int prec) {
  if (isnan(v)) snprintf(buf, n, "null");
  else snprintf(buf, n, "%.*f", prec, v);
  return buf;
}

bool publishReading(const Reading& r, bool buffered) {
  char p[512], t[16], hm[16];
  snprintf(p, sizeof(p),
    "{\"ts\":%lu,\"seq\":%lu,\"buffered\":%s,"
    "\"dc_output_voltage_v\":%.2f,\"battery_voltage_v\":%.2f,\"battery_current_a\":%.2f,"
    "\"total_dc_load_current_a\":%.2f,\"total_dc_load_power_kw\":%.3f,"
    "\"battery_remaining_capacity_pct\":%.1f,\"room_temperature_c\":%s,\"indoor_humidity_pct\":%s,"
    "\"battery_discharge_times\":%u,\"mains_on\":%s,\"llvd_open\":%s,\"blvd_open\":%s}",
    (unsigned long)r.ts, (unsigned long)r.seq, buffered ? "true" : "false",
    r.v, r.v, r.battI, r.load, r.v * r.load / 1000.0f, r.pct,
    jnum(t, sizeof(t), r.roomT, 1), jnum(hm, sizeof(hm), r.hum, 1), r.discharges,
    r.mains ? "true" : "false", r.llvd ? "true" : "false", r.blvd ? "true" : "false");
  return mqtt.publish(topic, p);
}

bool linkUp() {
  return digitalRead(PIN_LINK) == LOW && WiFi.status() == WL_CONNECTED;
}

void connectMqtt() {
  if (mqtt.connected() || !linkUp()) return;
  char clientId[40];
  snprintf(clientId, sizeof(clientId), "aau-bts-%s-%04lx", SITE_ID, (unsigned long)(esp_random() & 0xffff));
  if (mqtt.connect(clientId)) {
    char metaTopic[64], meta[200];
    snprintf(metaTopic, sizeof(metaTopic), "%s/%s/meta", TOPIC_PREFIX, SITE_ID);
    snprintf(meta, sizeof(meta),
      "{\"name\":\"%s (ESP32 monitor)\",\"chemistry\":\"%s\",\"rated_capacity_ah\":%.0f,"
      "\"bbuv_v\":%.1f,\"llvd_v\":%.1f,\"blvd_v\":%.1f}", SITE_ID, CHEMISTRY, RATED_AH, BBUV_V, LLVD_V, BLVD_V);
    mqtt.publish(metaTopic, meta, true);
    Serial.println("MQTT connected");
  }
}

void showLcd(const Reading& r, float backupH, bool critical) {
  char l1[17], l2[17];
  snprintf(l1, sizeof(l1), "%5.2fV %5.1fA %s", r.v, r.load, r.mains ? "AC" : "BT");
  if (r.blvd) snprintf(l2, sizeof(l2), "BLVD: SITE DOWN ");
  else if (r.llvd) snprintf(l2, sizeof(l2), "LLVD  buf:%-5d", ringCount);
  else snprintf(l2, sizeof(l2), "Bk%4.1fh %s b%-3d", backupH, critical ? "CRIT" : (r.mains ? "OK  " : "BATT"), ringCount);
  // Pad to 16 characters so text from the previous screen does not linger
  for (char* l : {l1, l2}) {
    size_t n = strlen(l);
    while (n < 16) l[n++] = ' ';
    l[16] = '\0';
  }
  lcd.setCursor(0, 0); lcd.print(l1);
  lcd.setCursor(0, 1); lcd.print(l2);
}

// ---------------- setup / loop ----------------
void setup() {
  Serial.begin(115200);
  pinMode(PIN_MAINS, INPUT);
  pinMode(PIN_LINK, INPUT);
  for (int p : {PIN_LED_OK, PIN_LED_BATT, PIN_LED_CRIT, PIN_RELAY}) pinMode(p, OUTPUT);
  analogReadResolution(12);
  dht.setup(PIN_DHT, DHTesp::DHT22);
  lcd.init(); lcd.backlight();
  lcd.print("BTS power mon.");
  snprintf(topic, sizeof(topic), "%s/%s/telemetry", TOPIC_PREFIX, SITE_ID);

  WiFi.begin(WIFI_SSID, WIFI_PASS, 6);
  lcd.setCursor(0, 1); lcd.print("WiFi...");
  while (WiFi.status() != WL_CONNECTED) delay(200);

  // Timestamps must be right even for readings sent hours later from the buffer
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  lcd.setCursor(0, 1); lcd.print("NTP...  ");
  while (time(nullptr) < 1700000000) delay(200);

  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(768);
  lcd.clear();
}

void loop() {
  connectMqtt();
  mqtt.loop();

  uint32_t now = millis();
  if (now - lastSample >= SAMPLE_MS) {
    float dtH = (now - lastSample) / 3600000.0f;
    lastSample = now;

    Reading r;
    r.ts = (uint32_t)time(nullptr);
    r.seq = seq++;
    r.v = readScaled(PIN_V, 40.0, 56.0);
    r.load = readScaled(PIN_I, 0.0, 60.0);
    r.mains = digitalRead(PIN_MAINS) == LOW;
    TempAndHumidity th = dht.getTempAndHumidity();
    r.roomT = isnan(th.temperature) ? NAN : th.temperature;
    r.hum = isnan(th.humidity) ? NAN : th.humidity;

    if (!r.mains && wasMainsOn) discharges++;
    wasMainsOn = r.mains;
    r.discharges = discharges;

    // Battery current and the coulomb counter (real build: measured on the battery shunt)
    float soc = 1.0f - ahOut / RATED_AH;
    if (r.mains) {
      float charge = soc < 0.999f ? fminf(0.1f * RATED_AH, 0.25f * RATED_AH * (1 - soc) + 2) : 0.2f;
      ahOut = fmaxf(0, ahOut - charge * dtH);
      if (soc >= 0.999f) ahOut = 0;
      r.battI = charge;
      llvdOpen = blvdOpen = false;
    } else {
      float drawn = blvdOpen ? 0.2f : r.load;
      ahOut += drawn * dtH;
      r.battI = -drawn;
      if (r.v <= LLVD_V) llvdOpen = true;
      if (r.v <= BLVD_V) blvdOpen = true;
    }
    r.pct = fmaxf(0, 100.0f * (1.0f - ahOut / RATED_AH));
    r.llvd = llvdOpen;
    r.blvd = blvdOpen;

    // Local estimate, so the site still raises an alarm with no network
    float backupH = fmaxf(0, r.pct / 100.0f - SOC_AT_LLVD) * RATED_AH / fmaxf(r.load, 1);
    bool critical = r.blvd || r.llvd || (!r.mains && backupH < 1.0f);
    digitalWrite(PIN_LED_OK, r.mains && !critical);
    digitalWrite(PIN_LED_BATT, !r.mains && !critical);
    digitalWrite(PIN_LED_CRIT, critical);
    digitalWrite(PIN_RELAY, critical);   // alarm dry contact (real build: also send SMS via GSM)

    if (mqtt.connected() && ringCount == 0) {
      if (!publishReading(r, false)) ringPush(r);
    } else {
      ringPush(r);
    }
    showLcd(r, backupH, critical);
    Serial.printf("seq=%lu V=%.2f I=%.1f mains=%d pct=%.1f buffered=%d dropped=%lu\n",
      (unsigned long)r.seq, r.v, r.load, r.mains, r.pct, ringCount, (unsigned long)dropped);
  }

  // Store and forward: send the backlog, oldest first, a few per pass
  for (int i = 0; i < FLUSH_PER_LOOP && ringCount > 0 && mqtt.connected(); i++) {
    if (!publishReading(ring[ringHead], true)) break;
    ringHead = (ringHead + 1) % BUFFER_SIZE;
    ringCount--;
    mqtt.loop();
  }

  if (!linkUp() && mqtt.connected()) mqtt.disconnect();   // "Link" switch off = network lost
  delay(10);
}
