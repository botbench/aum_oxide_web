# AUM → OXI One Converter (Web)

Browser-based converter for [AUM](https://kymatica.com/apps/aum) `.aum_midimap` files to [OXI One](https://oxiinstruments.com) `.oxiindef` instrument definitions. Runs entirely offline — no data leaves the device.

**Live app:** [https://botbench.github.io/aum_oxide_web/](https://botbench.github.io/aum_oxide_web/)

---

## Docker

### Build

```bash
docker build -t aum-oxide-web .
```

### Run

```bash
docker run -p 8000:8000 aum-oxide-web
```

Then open [http://localhost:8000](http://localhost:8000).

### Kubernetes / OpenShift

```yaml
apiVersion: apps/v1
kind: Deployment
metadata:
  name: aum-oxide-web
spec:
  replicas: 1
  selector:
    matchLabels:
      app: aum-oxide-web
  template:
    metadata:
      labels:
        app: aum-oxide-web
    spec:
      containers:
        - name: aum-oxide-web
          image: aum-oxide-web:latest
          ports:
            - containerPort: 8000
---
apiVersion: v1
kind: Service
metadata:
  name: aum-oxide-web
spec:
  selector:
    app: aum-oxide-web
  ports:
    - port: 8000
      targetPort: 8000
```

---

## License

MIT — see [LICENSE](LICENSE) for details.
