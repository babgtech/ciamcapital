# Node 24 execute les .ts sans transpilation ni bundler : rien a construire.
FROM node:24-alpine

WORKDIR /app

# Les dependances d abord : cette couche ne se refait que si elles changent.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY src ./src
COPY sondes ./sondes

# Aucun secret dans l image. Tout ce qui est sensible est injecte au
# DEMARRAGE du conteneur par env_file (lecon du §6 de BOLO).
ENV NODE_ENV=production \
    PORT_SANTE=8091 \
    RETENTION_JOURS=14

# Le collecteur ecrit ici. Monte depuis l hote pour survivre a une recreation.
RUN mkdir -p /app/donnees && chown -R node:node /app/donnees
VOLUME ["/app/donnees"]

EXPOSE 8091
USER node

# Le collecteur ne lit AUCUNE cle : il n a aucun secret a se faire voler.
CMD ["node", "src/collecteur.ts"]
