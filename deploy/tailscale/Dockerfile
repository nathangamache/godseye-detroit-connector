# Tailscale sidecar: the official image, pinned by digest, made to run as a non-root user.
# Userspace networking (no /dev/net/tun, no NET_ADMIN). The only change is a state directory
# owned by uid 10002 so the named volume initializes with that ownership.
# FROM names the image directly (no ARG) so Dependabot (.github/dependabot.yml) can update it.
FROM tailscale/tailscale:v1.106.4@sha256:f35eb2bb8142b452a8f3bd04b163406200c3a28cb11437b539efdec9bad23a9c
RUN mkdir -p /var/lib/tailscale && chown 10002:10002 /var/lib/tailscale && chmod 700 /var/lib/tailscale
USER 10002:10002
