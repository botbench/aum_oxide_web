FROM nginx:1.27-alpine

LABEL org.opencontainers.image.title="AUM → OXI One Converter" \
      org.opencontainers.image.description="Browser-based AUM MIDI map to OXI One instrument definition converter" \
      org.opencontainers.image.version="1.0.0" \
      org.opencontainers.image.source="https://github.com/botbench/aum_oxide" \
      org.opencontainers.image.licenses="MIT"

RUN rm /etc/nginx/conf.d/default.conf
COPY nginx.conf /etc/nginx/conf.d/app.conf

COPY index.html app.js icon.svg manifest.json sw.js /usr/share/nginx/html/

EXPOSE 8000
