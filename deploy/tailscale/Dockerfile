# Tailscale sidecar: the official image, pinned by digest, made to run as a non-root user.
# Userspace networking (no /dev/net/tun, no NET_ADMIN). The only change is a state directory
# owned by uid 10002 so the named volume initializes with that ownership.
# FROM names the image directly (no ARG) so Dependabot (.github/dependabot.yml) can update it.
FROM tailscale/tailscale:v1.106.6@sha256:b6f00ab1c0a8423591e587847c58ac21f64c043fc644a161a7f85791dbd94f45
RUN mkdir -p /var/lib/tailscale && chown 10002:10002 /var/lib/tailscale && chmod 700 /var/lib/tailscale
USER 10002:10002
