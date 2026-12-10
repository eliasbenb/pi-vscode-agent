FROM node:24-bookworm

RUN apt-get update && apt-get install -y --no-install-recommends \
    xvfb x11-xserver-utils xdotool ffmpeg \
    libasound2 libatk-bridge2.0-0 libgbm1 libgtk-3-0 libnss3 libxkbfile1 libxshmfence1 \
    fonts-inter fonts-jetbrains-mono fonts-noto-color-emoji dmz-cursor-theme \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -m 1777 /home/user

WORKDIR /work
COPY package.json ./
RUN npm install --no-audit --no-fund

ENV HOME=/home/user \
    XCURSOR_THEME=DMZ-White \
    XCURSOR_SIZE=24
