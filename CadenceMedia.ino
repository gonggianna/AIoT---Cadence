#include <Arduino.h>
#include <ESP_I2S.h>
#include <WebServer.h>
#include <WiFi.h>
#include <esp_camera.h>
#include <stdlib.h>

constexpr char AP_NAME[] = "Cadence-Media";
// Replace this with your own password of at least 8 characters before uploading.
constexpr char AP_PASSWORD[] = "cadence-bench";
constexpr unsigned AUDIO_SECONDS = 2;

WebServer server(80);
I2SClass microphone;
bool cameraReady = false;
bool microphoneReady = false;

bool startCamera() {
  // These signals run through the XIAO Sense expansion connector.
  camera_config_t config = {};
  config.pin_pwdn = -1;
  config.pin_reset = -1;
  config.pin_xclk = 10;
  config.pin_sccb_sda = 40;
  config.pin_sccb_scl = 39;
  config.pin_d0 = 15;
  config.pin_d1 = 17;
  config.pin_d2 = 18;
  config.pin_d3 = 16;
  config.pin_d4 = 14;
  config.pin_d5 = 12;
  config.pin_d6 = 11;
  config.pin_d7 = 48;
  config.pin_vsync = 38;
  config.pin_href = 47;
  config.pin_pclk = 13;
  config.xclk_freq_hz = 20000000;
  config.ledc_timer = LEDC_TIMER_0;
  config.ledc_channel = LEDC_CHANNEL_0;
  config.pixel_format = PIXFORMAT_JPEG;
  config.frame_size = FRAMESIZE_QVGA;
  config.jpeg_quality = 12;
  config.fb_count = 1;
  config.fb_location = CAMERA_FB_IN_PSRAM;
  config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;

  esp_err_t result = esp_camera_init(&config);
  if (result != ESP_OK) {
    Serial.printf("Camera initialization failed (0x%x)\n", static_cast<unsigned>(result));
    return false;
  }
  return true;
}

void serveSnapshot() {
  if (!cameraReady) {
    server.send(503, "text/plain", "Camera initialization failed. Check Serial Monitor.");
    return;
  }

  // The single framebuffer may contain a frame from before the request.
  camera_fb_t *frame = esp_camera_fb_get();
  if (frame != nullptr) {
    esp_camera_fb_return(frame);
  }
  frame = esp_camera_fb_get();
  if (frame == nullptr || frame->len == 0) {
    if (frame != nullptr) {
      esp_camera_fb_return(frame);
    }
    server.send(500, "text/plain", "Could not capture a JPEG.");
    return;
  }
  server.sendHeader("Cache-Control", "no-store");
  server.send_P(200, "image/jpeg", reinterpret_cast<const char *>(frame->buf), frame->len);
  esp_camera_fb_return(frame);
}

void serveRecording() {
  if (!microphoneReady) {
    server.send(503, "text/plain", "Microphone initialization failed. Check Serial Monitor.");
    return;
  }

  size_t size = 0;
  uint8_t *wav = microphone.recordWAV(AUDIO_SECONDS, &size);
  if (wav == nullptr) {
    server.send(500, "text/plain", "Could not record a WAV.");
    return;
  }

  server.sendHeader("Cache-Control", "no-store");
  server.send_P(200, "audio/wav", reinterpret_cast<const char *>(wav), size);
  free(wav);
}

void setup() {
  Serial.begin(115200);

  cameraReady = startCamera();
  microphone.setPinsPdmRx(42, 41);  // PDM clock, PDM data
  microphoneReady = microphone.begin(I2S_MODE_PDM_RX, 16000,
                                      I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO);

  WiFi.mode(WIFI_AP);
  if (!WiFi.softAP(AP_NAME, AP_PASSWORD)) {
    Serial.println("Could not start Wi-Fi access point.");
    return;
  }

  server.on("/health", HTTP_GET, []() {
    String status = String("{\"camera\":") + (cameraReady ? "true" : "false")
                    + ",\"mic\":" + (microphoneReady ? "true" : "false") + "}";
    server.send(200, "application/json", status);
  });
  server.on("/snapshot.jpg", HTTP_GET, serveSnapshot);
  server.on("/mic.wav", HTTP_GET, serveRecording);
  server.begin();

  Serial.printf("Camera: %s, microphone: %s\n",
                cameraReady ? "ready" : "failed", microphoneReady ? "ready" : "failed");
  Serial.print("Join ");
  Serial.print(AP_NAME);
  Serial.print(" and open http://");
  Serial.print(WiFi.softAPIP());
  Serial.println("/health");
}

void loop() {
  server.handleClient();
  delay(2);
}
